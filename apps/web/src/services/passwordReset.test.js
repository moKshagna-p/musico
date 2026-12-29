import test from 'node:test'
import assert from 'node:assert/strict'

import { requestReset } from './passwordReset.js'

test('web and mobile distinguish unavailable delivery, throttling and a successful request', async () => {
  const request = error => requestReset({
    requestPasswordReset: async body => {
      assert.deepEqual(body, { email: 'listener@example.org' })
      return { error }
    },
  }, ' listener@example.org ')

  assert.match(await request({ status: 400, code: 'RESET_PASSWORD_DISABLED' }), /unavailable/)
  assert.match(await request({ status: 429 }), /Wait a minute/)
  assert.equal(await request(null), null)
})
