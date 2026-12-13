import { expect, test } from 'bun:test'

import { fetchRecentAppleAlbums, isRecentReleaseDate, parseBillboard200Albums } from './charts'

const savedChart = await Bun.file(new URL('./fixtures/billboard-200.html', import.meta.url)).text()

test('parses saved chart rows even when row and field classes gain extra tokens', () => {
  const expected = [
    { rank: 1, name: 'Bass Persuades', artist: 'Miley' },
    { rank: 2, name: 'Dandelion', artist: 'Ella Langley' },
    { rank: 3, name: "That's Just Me", artist: 'Riley Green' },
  ]
  expect(parseBillboard200Albums(savedChart)).toEqual(expected)
  for (const quote of ['"', "'"]) {
    for (const [before, after] of [['', ' highlighted'], ['layout ', ''], ['layout\t', '\n highlighted']]) {
      const html = savedChart.replace(/class="(chart-item(?:-position|-headline|-subheadline)?)"/g,
        (_, className) => `class = ${quote}${before}${className}${after}${quote}`)
      expect(parseBillboard200Albums(html)).toEqual(expected)
    }
  }
})

test('class name substrings and data attributes do not count as chart classes', () => {
  const fakeRow = row(1, 'Wrong album', 'Wrong artist', 1).replace('class="chart-item"', 'class="chart-item-wrapper"')
  const fakeField = row(2, 'Wrong album', 'Wrong artist', 1).replace('class="chart-item-headline"', 'data-class="chart-item-headline"')
  const prefixedField = row(3, 'Wrong album', 'Wrong artist', 1).replace('class="chart-item-headline"', 'class="other-chart-item-headline"')
  expect(parseBillboard200Albums(fakeRow + fakeField + prefixedField + row(4, 'Album', 'Artist', 10))).toEqual([
    { rank: 4, name: 'Album', artist: 'Artist' },
  ])
})

const row = (rank: number, name: string, artist: string, weeks: number) => `
  <div class="chart-item" id="song-${rank}">
    <div class="chart-item-position">${rank}</div>
    <h2 class="chart-item-headline">${name}</h2>
    <h3 class="chart-item-subheadline">${artist}</h3>
    <div class="chart-item-last-week">2</div>
    <div class="chart-item-peak-pos">1</div>
    <div class="chart-item-weeks-on">${weeks}</div>
  </div>`

test('chart ranks come from row positions rather than historical statistics', () => {
  const html = row(1, 'Dandelion', 'Ella Langley', 24)
    + row(2, 'That&#39;s Just Me', 'Riley Green', 71)
    + row(3, '21', 'Adele', 15)
  expect(parseBillboard200Albums(html)).toEqual([
    { rank: 1, name: 'Dandelion', artist: 'Ella Langley' },
    { rank: 2, name: "That's Just Me", artist: 'Riley Green' },
    { rank: 3, name: '21', artist: 'Adele' },
  ])
  expect(parseBillboard200Albums(html, 2)).toHaveLength(2)
})

test('an incomplete chart response fails instead of producing unrelated page text', () => {
  expect(() => parseBillboard200Albums('<div>1</div><h2>News</h2><h3>Author</h3>')).toThrow()
  expect(() => parseBillboard200Albums('<div class="chart-item"><div class="chart-item-position">1</div></div>')).toThrow()
})

test('entities decode once, so an escaped entity stays as text', () => {
  expect(parseBillboard200Albums(row(1, 'Love &amp;lt;3', 'Simon &amp; Garfunkel', 1))).toEqual([
    { rank: 1, name: 'Love &lt;3', artist: 'Simon & Garfunkel' },
  ])
})

test('the window covers 28 UTC calendar days and excludes invalid, partial and future dates', () => {
  const now = Date.parse('2027-01-03T23:59:59Z')
  const dates = ['2027-01-03', '2026-12-07', '2026-12-06', '2027-01-04', '2026', '2027-01', null, 'unknown']
  expect(dates.filter(date => isRecentReleaseDate(date, now))).toEqual(['2027-01-03', '2026-12-07'])
  expect(isRecentReleaseDate('2026-02-30', Date.parse('2026-03-03'))).toBe(false)
})

test('only new release shelves supply candidates and catalog dates set the order', async () => {
  const original = globalThis.fetch
  const shelf = (title, ids) => ({
    header: { item: { titleLink: { title } } },
    items: ids.map(id => ({ contentDescriptor: { kind: 'album', identifiers: { storeAdamID: id } } })),
  })
  const sections = [shelf('Trending Songs', ['9']), shelf('New This Week', ['1', '2']), shelf('Recent Releases', ['2', '3', '4'])]
  const item = { collectionType: 'Album', artistName: 'Artist', collectionName: 'Album', releaseDate: '2026-12-04T08:00:00Z' }
  const requests = []
  globalThis.fetch = async (url) => {
    requests.push(url)
    if (url === 'https://music.apple.com/us/new') {
      return new Response(`<script id="serialized-server-data">${JSON.stringify({ data: [{ data: { sections } }] })}</script>`)
    }
    return Response.json({ results: [
      { ...item, collectionId: 1 },
      { ...item, collectionId: 2, collectionName: 'Newest', releaseDate: '2026-12-11T08:00:00Z' },
      { ...item, collectionId: 3, releaseDate: '2026-12-13T08:00:00Z' },
      { ...item, collectionId: 4, releaseDate: '2026-10-01T08:00:00Z' },
      { ...item, collectionId: 9 },
    ] })
  }
  try {
    expect(await fetchRecentAppleAlbums(Date.parse('2026-12-12'))).toEqual([
      { artist: 'Artist', name: 'Newest', releaseDate: '2026-12-11' },
      { artist: 'Artist', name: 'Album', releaseDate: '2026-12-04' },
    ])
    expect(requests).toHaveLength(2)
    expect(new URL(requests[1]).searchParams.get('id')).toBe('1,2,3,4')
  } finally {
    globalThis.fetch = original
  }
})

test('reads both release shelves from a saved Apple Music page and skips Coming Soon', async () => {
  const page = await Bun.file(new URL('./fixtures/apple-music-new.html', import.meta.url)).text()
  const original = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url) => {
    requests.push(String(url))
    if (requests.length === 1) return new Response(page)
    return Response.json({ results: [
      { collectionType: 'Album', collectionId: 6842594048, artistName: 'Don Toliver', collectionName: 'NITROUS', releaseDate: '2026-12-04T08:00:00Z' },
      { collectionType: 'Album', collectionId: 6844984231, artistName: 'Justice', collectionName: 'Grand Theft Auto VI: Original Score', releaseDate: '2026-12-11T08:00:00Z' },
    ] })
  }
  try {
    expect(await fetchRecentAppleAlbums(Date.parse('2026-12-13'))).toEqual([
      { artist: 'Justice', name: 'Grand Theft Auto VI: Original Score', releaseDate: '2026-12-11' },
      { artist: 'Don Toliver', name: 'NITROUS', releaseDate: '2026-12-04' },
    ])
    expect(new URL(requests[1]).searchParams.get('id')).toBe('6844984231,6842594048')
  } finally {
    globalThis.fetch = original
  }
})

test('full shelves include albums beyond the previews in bounded date lookups', async () => {
  const original = globalThis.fetch
  const saved = await Bun.file(new URL('./fixtures/apple-music-new.html', import.meta.url)).text()
  const rooms = []
  const batches = []
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    if (url.pathname === '/us/new') return new Response(saved)
    if (url.pathname.startsWith('/us/room/')) {
      rooms.push(url.pathname)
      const items = Array.from({ length: 55 }, (_, index) => ({
        contentDescriptor: { kind: 'album', identifiers: { storeAdamID: String(rooms.length * 100 + index) } },
      }))
      const page = { data: [{ data: { sections: [{ items }] } }] }
      return new Response(`<script id="serialized-server-data">${JSON.stringify(page)}</script>`)
    }
    const ids = url.searchParams.get('id').split(',')
    batches.push(ids.length)
    return Response.json({ results: ids.map(id => ({
      collectionType: 'Album', collectionId: Number(id), artistName: 'Artist',
      collectionName: 'Album ' + id, releaseDate: '2026-12-11T08:00:00Z',
    })) })
  }
  try {
    const albums = await fetchRecentAppleAlbums(Date.parse('2026-12-13'), true)
    expect(rooms).toEqual(['/us/room/6845890069', '/us/room/6845890045'])
    expect(batches).toEqual([100, 12])
    expect(albums).toHaveLength(112)
  } finally {
    globalThis.fetch = original
  }
})
