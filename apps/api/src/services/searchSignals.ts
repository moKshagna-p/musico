import { sql } from 'drizzle-orm'

import { db } from '../core/db'
import { userSearchTrend } from '../core/schema'

const normalizeQuery = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')

export const recordSearchQuery = async (query: string) => {
  const displayQuery = String(query ?? '').trim().replace(/\s+/g, ' ').slice(0, 120)
  const normalizedQuery = normalizeQuery(displayQuery)
  if (!normalizedQuery) return

  const now = new Date()

  await db
    .insert(userSearchTrend)
    .values({
      normalizedQuery,
      displayQuery,
      searchCount: 1,
      createdAt: now,
      updatedAt: now,
      lastSearchedAt: now,
    })
    .onConflictDoUpdate({
      target: userSearchTrend.normalizedQuery,
      set: {
        displayQuery,
        searchCount: sql`${userSearchTrend.searchCount} + 1`,
        updatedAt: now,
        lastSearchedAt: now,
      },
    })
}
