import { QueryClient } from '@tanstack/react-query'
import { expect, test } from 'bun:test'

import { recentFromHome } from './home'

const recentReleases = [{ id: 'm:1', name: 'Discovery', artists: ['Daft Punk'] }]
const ttl = 5 * 60 * 1000

test('Discover reuses recent releases only for the remaining Home freshness window', async () => {
  const client = new QueryClient()
  const updatedAt = Date.now() - 2 * 60 * 1000
  client.setQueryData(['home-sections'], { recentReleases }, { updatedAt })
  const options = {
    queryKey: ['featured', 'recent-popular'],
    queryFn: async () => [],
    staleTime: ttl,
    ...recentFromHome(client),
  }
  expect(await client.fetchQuery(options)).toEqual(recentReleases)
  expect(client.getQueryState(options.queryKey)?.dataUpdatedAt).toBe(updatedAt)

  client.clear()
  client.setQueryData(['home-sections'], { recentReleases }, { updatedAt: Date.now() - ttl - 1 })
  expect(await client.fetchQuery({ ...options, ...recentFromHome(client) })).toEqual([])
})

test('Discover fetches its own data after missing, empty, failed or invalidated Home queries', async () => {
  const client = new QueryClient()
  expect(recentFromHome(client)).toEqual({})
  client.setQueryData(['home-sections'], { recentReleases: [] })
  expect(recentFromHome(client)).toEqual({})
  client.setQueryData(['home-sections'], { recentReleases, error: 'Failed' })
  expect(recentFromHome(client)).toEqual({})
  client.setQueryData(['home-sections'], { recentReleases })
  await client.invalidateQueries({ queryKey: ['home-sections'] })
  expect(recentFromHome(client)).toEqual({})
})
