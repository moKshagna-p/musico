import type { QueryClient } from '@tanstack/react-query'

import type { homeSectionsQuery } from './api'

// Both endpoints return the same 24 recent releases. Keep the original timestamp so
// switching tabs doesn't extend freshness, and leave failed or empty sections to Discover.
export const recentFromHome = (client: QueryClient) => {
  const home = client.getQueryState<Awaited<ReturnType<typeof homeSectionsQuery.queryFn>>>(['home-sections'])
  if (home?.status !== 'success' || !home.data?.recentReleases.length || home.data.error || home.isInvalidated) return {}
  return { initialData: home.data.recentReleases, initialDataUpdatedAt: home.dataUpdatedAt }
}
