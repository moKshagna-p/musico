import { expect, test } from 'bun:test'

// A child process so the app loads with placeholder env instead of the developer's real database.
const runScript = async (script: string) => {
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      DATABASE_URL: 'postgres://user:pass@localhost:5432/test',
      BETTER_AUTH_URL: 'http://localhost:4000',
      BETTER_AUTH_SECRET: 'test-secret-that-is-long-enough-for-better-auth',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])

  expect(exitCode, stderr).toBe(0)
  return { stderr, result: JSON.parse(stdout.trim().split('\n').at(-1)!) }
}

test('edge-cacheable responses are marked no-transform, others keep their Cache-Control', async () => {
  const { stderr, result } = await runScript(`
    const { createApp } = await import('./src/index.ts')
    const app = createApp()
      .get('/edge', ({ set }) => { set.headers['Cache-Control'] = 'public, max-age=60, s-maxage=300'; return {} })
      .get('/private', ({ set }) => { set.headers['Cache-Control'] = 'no-store'; return {} })
    const read = async (path) => (await app.handle(new Request('http://localhost' + path))).headers.get('cache-control')
    console.log(JSON.stringify([await read('/edge'), await read('/private')]))
  `)

  expect(stderr).toBe('')
  expect(result).toEqual(['public, max-age=60, s-maxage=300, no-transform', 'no-store'])
})

test('unexpected errors return a generic body instead of the thrown message', async () => {
  const { result } = await runScript(`
    const { t } = await import('elysia')
    const { createApp } = await import('./src/index.ts')
    const app = createApp()
      .get('/plain', () => { throw new Error('relation "secret_table" does not exist') })
      // Postgres and network errors carry their own code, which Elysia adopts as the error code.
      .get('/coded', () => { throw Object.assign(new Error('violates "secret_index"'), { code: '23505' }) })
      .get('/status', ({ set }) => { set.status = 503; throw new Error('secret upstream') })
      .get('/validated', ({ query }) => query, { query: t.Object({ n: t.Numeric() }) })
    const read = async (path) => {
      const response = await app.handle(new Request('http://localhost' + path))
      return { status: response.status, requestId: response.headers.get('x-request-id'), body: await response.text() }
    }
    console.log(JSON.stringify(await Promise.all(['/plain', '/coded', '/status', '/validated?n=x'].map(read))))
  `)

  const [plain, coded, status, validated] = result
  expect([plain.status, coded.status, status.status, validated.status]).toEqual([500, 500, 503, 422])
  for (const response of [plain, coded, status]) {
    expect(response.body).not.toContain('secret')
    expect(JSON.parse(response.body)).toEqual({ error: 'Something went wrong. Please try again.', requestId: response.requestId })
  }
  expect(JSON.parse(validated.body).type).toBe('validation')
})

test('Google requires both credentials and only redirects to trusted web and mobile origins', async () => {
  const { result } = await runScript(`
    // Better Auth skips trusted-origin checks in test mode.
    process.env.NODE_ENV = 'production'
    process.env.ALLOWED_ORIGIN = 'http://localhost:5173'
    process.env.GOOGLE_CLIENT_ID = 'web-client'
    process.env.GOOGLE_CLIENT_SECRET = ''
    const { env } = await import('./src/core/env.ts')
    const missingSecret = !env.GOOGLE_OAUTH
    process.env.GOOGLE_CLIENT_SECRET = 'private-client-secret'
    const { app } = await import('./src/index.ts')
    const { auth } = await import('./src/auth.ts')
    const ctx = await auth.$context
    ctx.internalAdapter.createVerificationValue = async value => value
    const base = 'http://localhost:4000/api/'
    const options = await (await app.handle(new Request(base + 'sign-in-options'))).json()
    const start = async callbackURL => {
      const response = await app.handle(new Request(base + 'auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
        body: JSON.stringify({ provider: 'google', callbackURL }),
      }))
      if (!response.ok) return response.status
      const url = new URL((await response.json()).url)
      return [url.origin, url.searchParams.get('client_id'), url.searchParams.get('redirect_uri'),
        url.searchParams.has('state'), url.searchParams.has('code_challenge'), url.href.includes('private-client-secret')]
    }
    console.log(JSON.stringify([missingSecret, options, await start('http://localhost:5173/'),
      await start('musico://auth'), await start('https://untrusted.invalid/')]))
  `)
  const google = ['https://accounts.google.com', 'web-client', 'http://localhost:4000/api/auth/callback/google', true, true, false]
  expect(result).toEqual([true, { google: true }, google, google, 403])
})

test('Google and password can share a user only after explicit linking, with a sign-in method retained', async () => {
  const { result } = await runScript(`
    import { mock } from 'bun:test'
    process.env.NODE_ENV = 'development'
    const { memoryAdapter } = await import('better-auth/adapters/memory')
    import assert from 'node:assert/strict'
    const db = { user: [], session: [], account: [], verification: [] }
    mock.module('better-auth/adapters/drizzle', () => ({ drizzleAdapter: () => memoryAdapter(db) }))
    Object.assign(process.env, { GOOGLE_CLIENT_ID: 'web-client', GOOGLE_CLIENT_SECRET: 'private' })
    const { auth } = await import('./src/auth.ts')
    const provider = (await auth.$context).socialProviders[0]
    let email = 'listener@example.org'
    provider.validateAuthorizationCode = async () => ({ accessToken: 'fake-access' })
    provider.getUserInfo = async () => ({ user: { id: email, email, emailVerified: true, name: 'Listener' } })
    const origin = process.env.BETTER_AUTH_URL
    const base = origin + '/api/auth/'
    const cookies = response => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const post = (path, body, cookie = '', source = origin) => auth.handler(new Request(base + path, {
      method: 'POST', headers: { cookie, origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    const google = async (cookie = '') => {
      const start = await post(cookie ? 'link-social' : 'sign-in/social', {
        provider: 'google', callbackURL: origin + '/profile', errorCallbackURL: origin + '/auth',
      }, cookie)
      const state = new URL((await start.json()).url).searchParams.get('state')
      return auth.handler(new Request(base + 'callback/google?code=test&state=' + state, { headers: { cookie: cookies(start) } }))
    }
    const password = 'test-password'
    const add = cookie => post('add-password', { newPassword: password }, cookie)
    const remove = cookie => post('unlink-account', { providerId: 'google' }, cookie)
    const sessionId = async response => (await auth.api.getSession({ headers: { cookie: cookies(response) } })).user.id
    const signup = await post('sign-up/email', { email, name: 'Listener', password })
    const original = await sessionId(signup)
    const cookie = cookies(signup)
    assert.match((await google()).headers.get('location'), /account_not_linked/)
    email = 'other@example.org'
    assert.match((await google(cookie)).headers.get('location'), /error=/)
    assert.equal(db.account.length, 1)
    email = 'listener@example.org'
    assert.equal((await google(cookie)).headers.get('location'), origin + '/profile')
    const accounts = await auth.api.listUserAccounts({ headers: { cookie } })
    assert.deepEqual(accounts.map(account => account.providerId).sort(), ['credential', 'google'])
    assert.ok(accounts.every(account => account.userId === original && !account.password && !account.accessToken))
    assert.equal(await sessionId(await google()), original)
    assert.equal((await add(cookie)).status, 400)
    assert.equal((await remove(cookie)).status, 200)
    assert.match((await google()).headers.get('location'), /account_not_linked/)
    assert.equal(await sessionId(await post('sign-in/email', { email, password })), original)

    email = 'new@example.org'
    const first = await google()
    const social = cookies(first)
    const id = await sessionId(first)
    assert.equal((await remove(social)).status, 400)
    assert.equal((await add('')).status, 401)
    assert.equal((await post('add-password', { newPassword: password }, social, 'https://untrusted.invalid')).status, 403)
    assert.equal((await post('add-password', { newPassword: 'short' }, social)).status, 400)
    const current = db.session.find(session => session.userId === id)
    const created = current.createdAt
    current.createdAt = new Date(Date.now() - 2 * 86400000)
    assert.equal((await add(social)).status, 403)
    current.createdAt = created
    assert.equal((await add(social)).status, 200)
    assert.equal(await sessionId(await post('sign-in/email', { email, password })), id)
    assert.equal((await post('unlink-account', { providerId: 'credential' }, social)).status, 400)
    assert.equal((await remove(social)).status, 200)
    console.log(JSON.stringify(db.user.length))
  `)
  expect(result).toBe(2)
})

test('password recovery restricts test delivery, consumes links once and revokes existing sessions', async () => {
  const { result } = await runScript(`
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { memoryAdapter } from 'better-auth/adapters/memory'
    const db = { user: [], session: [], account: [], verification: [] }
    mock.module('better-auth/adapters/drizzle', () => ({ drizzleAdapter: () => memoryAdapter(db) }))
    const email = 'owner@example.org'
    const other = 'other@example.org'
    const origin = 'http://localhost:5173'
    Object.assign(process.env, { ALLOWED_ORIGIN: origin, RESEND_API_KEY: 're_test', RESEND_TEST_EMAIL: email })
    const sent = []
    globalThis.fetch = async (url, init) => {
      sent.push({ url, ...JSON.parse(init.body) })
      return Response.json({ id: 'test' })
    }
    const { auth } = await import('./src/auth.ts')
    const api = auth.api
    const signup = email => api.signUpEmail({ body: { email, name: 'Listener', password: 'old-password' }, asResponse: true })
    const cookies = (await signup(email)).headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const headers = { cookie: cookies }
    const original = (await api.getSession({ headers })).user.id
    await signup(other)
    const request = email => api.requestPasswordReset({ body: { email } })
    const unknown = await request('unknown@example.org')
    assert.deepEqual(await request(other), unknown)
    assert.equal(sent.length, 0)
    assert.deepEqual(await request(email), unknown)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, 'https://api.resend.com/emails')
    assert.deepEqual(sent[0].to, [email])
    assert.equal(sent[0].from, 'Musico <onboarding@resend.dev>')
    const link = () => new URL(sent.at(-1).text.split('\\n')[2])
    assert.equal(link().origin + link().pathname, origin + '/reset-password')
    assert.equal(link().search, '')
    const token = () => new URLSearchParams(link().hash.slice(1)).get('token')
    assert.ok(token())
    const verification = db.verification.find(row => row.value === original)
    assert.ok(!verification.identifier.includes(token()))
    assert.ok(Math.abs(verification.expiresAt.getTime() - Date.now() - 900000) < 5000)
    const reset = token => api.resetPassword({ body: { token, newPassword: 'new-password' }, asResponse: true })
    verification.expiresAt = new Date(0)
    assert.equal((await reset(token())).status, 400)
    await request(email)
    const valid = token()
    assert.equal((await reset(valid)).status, 200)
    assert.equal((await reset(valid)).status, 400)
    assert.equal(await api.getSession({ headers }), null)
    const login = password => api.signInEmail({ body: { email, password }, asResponse: true })
    assert.equal((await login('old-password')).status, 401)
    assert.equal((await (await login('new-password')).json()).user.id, original)
    console.log(JSON.stringify(sent.length))
  `)
  expect(result).toBe(2)
})
