import { expect, test } from 'bun:test'

const {
  buildSmartSearchResults,
  fetchRecentReleaseCandidatesFromDiscogs,
  findHomepageAlbums,
  isDiscogsCacheFresh,
  matchesSearchCacheQuery,
  normalizeSearchValue,
  rankSimilarAlbums,
  requestDiscogs,
  selectStoredSearchCache,
  shouldServeStoredSearchCache,
} = await import('./discogs')

test('rejects Discogs cache data at the six-hour ceiling', () => {
  expect(isDiscogsCacheFresh(new Date())).toBe(true)
  expect(isDiscogsCacheFresh(new Date(Date.now() - 1000 * 60 * 60 * 6))).toBe(false)
})

test('retries a transient Discogs network failure', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) throw new Error('network unavailable')
    return new Response(JSON.stringify({ results: [] }))
  }

  try {
    await expect(requestDiscogs('/database/search')).resolves.toEqual({ results: [] })
    expect(calls).toBe(2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('does not retry a non-retryable Discogs response', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return new Response('invalid request', { status: 400 })
  }

  try {
    await expect(requestDiscogs('/database/search')).rejects.toThrow('400')
    expect(calls).toBe(1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('aborts a stalled Discogs request', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (_, init) => {
    calls += 1
    return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  }

  try {
    await expect(requestDiscogs('/database/search')).rejects.toThrow()
    expect(calls).toBe(2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('keeps Unicode letters searchable', () => {
  expect(normalizeSearchValue('宇多田ヒカル')).toBe('宇多田ヒカル')
})

test('reuses matching search caches across cache key version changes', () => {
  expect(matchesSearchCacheQuery(
    { queryHash: 'v9-hash', normalizedQuery: 'daft punk' },
    'v10-hash',
    'daft punk',
  )).toBe(true)
  expect(matchesSearchCacheQuery(
    { queryHash: 'other-hash', normalizedQuery: 'radiohead' },
    'v10-hash',
    'daft punk',
  )).toBe(false)
})

test('only populated, unexpired searches inside the provider window skip a refresh', () => {
  const row = {
    payload: [{ id: 'm:1001', name: 'Discovery', artists: ['Daft Punk'] }],
    expiresAt: new Date(Date.now() + 60000),
    refreshedAt: new Date(),
  }
  expect(shouldServeStoredSearchCache(row)).toBe(true)
  expect(shouldServeStoredSearchCache({ ...row, expiresAt: new Date(0) })).toBe(false)
  expect(shouldServeStoredSearchCache({ ...row, refreshedAt: new Date(0) })).toBe(false)
  expect(shouldServeStoredSearchCache({ ...row, payload: [] })).toBe(false)
})

test('selects an older populated cache when the newest matching row is empty', () => {
  const populated = {
    queryHash: 'v9-hash',
    normalizedQuery: 'daft punk',
    payload: [{ id: 'm:1001', name: 'Discovery', artists: ['Daft Punk'] }],
  }

  expect(selectStoredSearchCache([
    { queryHash: 'v10-hash', normalizedQuery: 'daft punk', payload: [] },
    populated,
  ], 'v10-hash', 'daft punk')).toBe(populated)
})

test('ranks an exact artist and album match above a more popular partial result', () => {
  const result = buildSmartSearchResults(
    [
      { id: 'm:partial', name: 'Discovery Live', artists: ['Different Artist'], popularity: 10000, reviewCount: 1000 },
      { id: 'm:exact', name: 'Discovery', artists: ['Daft Punk'], popularity: 1, reviewCount: 0 },
    ],
    'Daft Punk Discovery',
  )

  expect(result.data[0]?.id).toBe('m:exact')
})


test('homepage candidate scan uses at most five search requests without fetching album details', async () => {
  const originalFetch = globalThis.fetch
  const paths: string[] = []
  let active = 0
  let maxActive = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    paths.push(url.pathname)
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 1))
    active--
    return Response.json({ results: [{
      id: paths.length, title: `Artist - Album ${paths.length}`, year: Number(url.searchParams.get('year')),
      format: ['Album'], cover_image: 'https://example.com/cover.jpg', community: { have: 100, want: 20 },
    }] })
  }
  try {
    const results = await fetchRecentReleaseCandidatesFromDiscogs(96, { hydrate: false })
    expect(results.length).toBeGreaterThan(0)
    expect(paths.length).toBeLessThanOrEqual(5)
    expect(paths.every((path) => path === '/database/search')).toBe(true)
    expect(maxActive).toBe(1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('configured relay keeps credentials out of its URL and bypasses Workers egress', async () => {
  const script = `
    process.env.DISCOGS_RELAY_URL = 'https://musico-web.vercel.app/api/discogs'
    process.env.DISCOGS_RELAY_SECRET = 'internal-secret'
    process.env.DISCOGS_TOKEN = 'provider-token'
    process.env.DISCOGS_MIN_REQUEST_INTERVAL_MS = '1'
    let received
    globalThis.fetch = async (url, options) => {
      if (!['follow', 'manual'].includes(options.redirect)) throw new Error('Unsupported Workers redirect mode')
      received = { url: String(url), headers: options.headers, redirect: options.redirect }
      return Response.json({ id: 1706292 })
    }
    const { requestDiscogs } = await import('./src/services/discogs.ts')
    const result = await requestDiscogs('/masters/1706292')
    console.log(JSON.stringify({ received, result }))
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  const { received, result } = JSON.parse(stdout)
  expect(received.url).toBe('https://musico-web.vercel.app/api/discogs?path=%2Fmasters%2F1706292')
  expect(received.headers.Authorization).toBe('Bearer internal-secret')
  expect(received.headers['x-discogs-authorization']).toBe('Discogs token=provider-token')
  expect(received.redirect).toBe('manual')
  expect(result.id).toBe(1706292)
})


test('configured relay refuses redirects without forwarding credentials to another origin', async () => {
  const script = `
    process.env.DISCOGS_RELAY_URL = 'https://musico-web.vercel.app/api/discogs'
    process.env.DISCOGS_RELAY_SECRET = 'internal-secret'
    process.env.DISCOGS_MIN_REQUEST_INTERVAL_MS = '1'
    let calls = 0
    globalThis.fetch = async (url, options) => {
      calls++
      if (options.redirect !== 'manual') throw new Error('Redirect could expose credentials')
      return new Response('', { status: 302, headers: { Location: 'https://other.example' } })
    }
    const { requestDiscogs } = await import('./src/services/discogs.ts')
    try { await requestDiscogs('/masters/1706292') }
    catch (error) { console.log(JSON.stringify({ calls, message: error.message })) }
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  const result = JSON.parse(stdout)
  expect(result.calls).toBe(1)
  expect(result.message).toContain('Discogs request failed: 302')
})

test('targeted homepage lookup uses one request even on throttling', async () => {
  const original = globalThis.fetch
  const urls: URL[] = []
  globalThis.fetch = async (input) => {
    urls.push(new URL(String(input)))
    return new Response('', { status: 429 })
  }
  try {
    await expect(findHomepageAlbums('Artist', 'Album')).rejects.toThrow('429')
    expect(urls).toHaveLength(1)
    expect(urls[0].searchParams.get('type')).toBe('master')
    expect(urls[0].searchParams.get('artist')).toBe('Artist')
    expect(urls[0].searchParams.get('release_title')).toBe('Album')
  } finally {
    globalThis.fetch = original
  }
})

test('search refreshes an expired artist catalog, keeps stale data on outages and corrects transposed recent titles', async () => {
  const script = `
    import { mock } from 'bun:test'
    import { drizzle } from 'drizzle-orm/pg-proxy'
    process.env.DISCOGS_MIN_REQUEST_INTERVAL_MS = '1'
    let scenario = 'fresh'
    let writes = 0
    let requests = 0
    const db = drizzle(async (sql, params) => {
      if (sql.startsWith('insert')) {
        writes++
        return { rows: [] }
      }
      if (sql.includes('stored_trending_album')) return { rows: [['Nitrous', ['Don Toliver']]] }
      if (params[1] !== 'don toliver') return { rows: [] }
      const now = new Date().toISOString()
      const expires = new Date(scenario === 'fresh' ? Date.now() + 60000 : 0).toISOString()
      const payload = [{ id: 'm:1', name: 'Octane', artists: ['Don Toliver'], releaseYear: 2026, searchCounts: { masters: 1, releases: 0 } }]
      return { rows: [['old-hash', 'don toliver', payload, expires, now, now, now]] }
    })
    mock.module('./src/core/db.ts', () => ({ db }))
    globalThis.fetch = async (input) => {
      requests++
      const url = new URL(String(input))
      if (scenario === 'offline') return new Response('', { status: 400 })
      if (scenario === 'weak' || scenario === 'failed-correction') {
        if (url.searchParams.get('type') === 'artist' && scenario === 'failed-correction') return new Response('', { status: 400 })
        if (url.searchParams.get('q') === 'Nitorus' && url.searchParams.get('type') === 'release') {
          return Response.json({ results: [{ id: 3, master_id: 4, title: 'ABC - XYZ' }] })
        }
      }
      if (scenario === 'empty' || url.searchParams.get('q')?.toLowerCase().includes('nitorus')) return Response.json({ results: [] })
      return Response.json({ results: [{ id: 2, title: 'Don Toliver - Nitrous', year: new Date().getFullYear(), format: ['File', 'Album'] }] })
    }
    const { searchReleases } = await import('./src/services/discogs.ts')
    const outcomes = []
    for (const mode of ['fresh', 'offline', 'empty', 'expired']) {
      scenario = mode
      const result = await searchReleases('Don Toliver')
      outcomes.push([result.data[0]?.name, requests, writes])
    }
    for (const q of ['Nitorus', 'Don Toliver Nitorus', 'Other Artist Nitorus']) {
      const result = await searchReleases(q)
      outcomes.push([result.data[0]?.name, result.correctedQuery])
    }
    for (const mode of ['weak', 'failed-correction']) {
      scenario = mode
      const result = await searchReleases('Nitorus')
      outcomes.push([result.data[0]?.name, result.correctedQuery])
    }
    console.log(JSON.stringify(outcomes))
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(exitCode, stderr).toBe(0)
  expect(JSON.parse(stdout)).toEqual([
    ['Octane', 0, 0], ['Octane', 1, 0], ['Octane', 3, 0], ['Nitrous', 5, 1],
    ['Nitrous', 'Don Toliver Nitrous'], ['Nitrous', 'Don Toliver Nitrous'], [null, null],
    ['Nitrous', 'Don Toliver Nitrous'], ['XYZ', null],
  ])
})

test('dated discovery finds standalone releases without treating reissues as new albums', async () => {
  const original = globalThis.fetch
  const calls = []
  const album = { title: 'Artist - Album', format: ['File', 'Album'], year: '2026' }
  globalThis.fetch = async input => {
    calls.push(new URL(String(input)))
    return Response.json({ results: [
      { ...album, type: 'release', id: 42, master_id: 0 },
      { ...album, type: 'release', id: 43, master_id: 21 },
      { ...album, type: 'master', id: 44 },
      { ...album, type: 'artist', id: 45 },
    ] })
  }
  try {
    const matches = await findHomepageAlbums('Artist', 'Album', 2026)
    expect(matches.map(album => album.id)).toEqual(['m:44', 'r:42'])
    expect(calls).toHaveLength(1)
    expect(calls[0].searchParams.get('year')).toBe('2026')
    expect(calls[0].searchParams.has('type')).toBe(false)
  } finally {
    globalThis.fetch = original
  }
})

test('search walks unequal catalogs once, including same-title records, EPs and editions beyond 60', async () => {
  const script = `
    import { mock } from 'bun:test'
    import { drizzle } from 'drizzle-orm/pg-proxy'
    process.env.DISCOGS_MIN_REQUEST_INTERVAL_MS = '1'
    const rows = new Map()
    const db = drizzle(async (sql, params) => {
      if (sql.startsWith('insert')) {
        rows.set(params[0], params)
        return { rows: [] }
      }
      return { rows: rows.has(params[0]) ? [rows.get(params[0])] : [] }
    })
    mock.module('./src/core/db.ts', () => ({ db }))
    const calls = []
    globalThis.fetch = async input => {
      const params = new URL(input).searchParams
      const type = params.get('type')
      const page = Number(params.get('page'))
      const size = Number(params.get('per_page'))
      const items = type === 'master' ? 64 : 127
      calls.push(type + page)
      const results = Array.from({ length: items }, (_, i) => ({
        id: i + 1, title: 'Band - Same', format: ['EP'], master_id: type === 'release' && i % 2 ? 1 : 0,
      })).slice((page - 1) * size, page * size)
      return Response.json({ results, pagination: { items, pages: Math.ceil(items / size) } })
    }
    const { searchReleases } = await import('./src/services/discogs.ts')
    const ids = []
    let offset = 0
    for (let i = 0; i < 25; i++) {
      const result = await searchReleases('Band', { offset, limit: 12 })
      ids.push(...result.data.map(album => album.id))
      if (!result.hasMore) break
      offset = result.nextOffset
    }
    console.log(JSON.stringify({ ids, calls }))
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(exitCode, stderr).toBe(0)
  const { ids, calls } = JSON.parse(stdout)
  expect(ids.sort()).toEqual([
    ...Array.from({ length: 64 }, (_, i) => 'm:' + (i + 1)),
    ...Array.from({ length: 127 }, (_, i) => 'r:' + (i + 1)),
  ].sort())
  expect(calls.sort()).toEqual(['master1', 'master2', 'release1', 'release2', 'release3'])
})

test('similar albums favor style and era, exclude reissues and diversify artists', () => {
  const seed = { id: 'm:1', name: 'Discovery', artists: ['Daft Punk'], genres: ['Electronic', 'House'], releaseYear: 2001 }
  const candidates = [
    seed,
    { ...seed, id: 'r:1', name: 'Discovery (Deluxe Edition)' },
    { ...seed, id: 'm:2', artists: ['A'], genres: ['Electronic'], popularity: 50000 },
    { ...seed, id: 'm:3', artists: ['B'], releaseYear: 1980 },
    { ...seed, id: 'm:4', artists: ['C'], genres: ['Rock'] },
    { ...seed, id: 'm:5', artists: ['B'], name: 'Closer', releaseYear: 2002 },
    { ...seed, id: 'm:6', artists: ['D'], genres: ['House'] },
  ]
  expect(rankSimilarAlbums(seed, candidates).map(album => album.id)).toEqual(['m:5', 'm:6', 'm:2'])
})

test('similar albums use the seed genre and style and return navigable master IDs', async () => {
  const original = globalThis.fetch
  const { getSimilarAlbums } = await import('./discogs')
  const calls: URL[] = []
  const warn = console.warn
  const warnings: string[] = []
  console.warn = (...args) => warnings.push(args.join(' '))
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    if (url.hostname !== 'api.discogs.com') throw new Error('Offline database')
    calls.push(url)
    if (url.pathname === '/releases/123') {
      return Response.json({ id: 123, title: 'Discovery', artists: [{ name: 'Daft Punk' }], genres: ['Electronic'], styles: ['House'] })
    }
    if (!url.searchParams.has('style')) return new Response(null, { status: 400 })
    return Response.json({ results: [
      { id: 1, title: 'Daft Punk - Discovery', year: 2001, genre: ['Electronic'], style: ['House'] },
      { id: 2, title: 'Daft Punk - Homework', year: 1997, genre: ['Electronic'], style: ['House'] },
    ] })
  }
  try {
    expect((await getSimilarAlbums('r:123')).map(album => album.id)).toEqual(['m:2'])
    expect(warnings.some(message => message.includes('catalog search failed') && message.includes('400'))).toBe(true)
    expect(Object.fromEntries(calls[1].searchParams)).toMatchObject({
      type: 'master', format: 'album', genre: 'Electronic', style: 'House', sort: 'have', sort_order: 'desc',
    })
  } finally {
    console.warn = warn
    globalThis.fetch = original
  }
})

test('hybrid ranking rewards shared listeners, credits and discovery without promoting unrelated records', () => {
  const seed = { id: 'm:1', name: 'Seed', artists: ['A', 'Guest'], genres: ['Rock'], releaseYear: 2020 }
  const popular = { ...seed, id: 'm:2', artists: ['B'], popularity: 50000 }
  const rare = { ...seed, id: 'm:3', artists: ['C'], popularity: 100 }
  const guest = { ...popular, id: 'm:4', artists: ['Guest'] }
  const other = { ...rare, id: 'm:5', artists: ['D'], genres: ['Jazz'] }
  const albums = [popular, rare, guest, other]
  expect(rankSimilarAlbums(seed, albums).map(album => album.id)).toEqual(['m:4', 'm:3', 'm:2'])
  const scores = new Map([['m:2', 0.8], ['m:5', 0.5]])
  expect(rankSimilarAlbums(seed, albums, scores).map(album => album.id)).toEqual(['m:2', 'm:4', 'm:3', 'm:5'])
  const related = { ...other, id: 'm:6', name: 'Related', genres: ['Rock'] }
  expect(rankSimilarAlbums(seed, [rare, related, other], scores).map(album => album.id)).toEqual(['m:6', 'm:3'])
})
