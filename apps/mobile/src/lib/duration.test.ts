import { expect, test } from 'bun:test'

import { formatDuration } from './duration'

test('track durations carry rounded seconds into the next minute', () => {
  expect(formatDuration(59_499)).toBe('0:59')
  expect(formatDuration(59_500)).toBe('1:00')
  expect(formatDuration()).toBe('–')
})
