import { Elysia } from 'elysia'
import { cors } from '@elysiajs/cors'
import { sql } from 'drizzle-orm'

import { auth } from './auth'
import { db } from './core/db'
import { env } from './core/env'
import {
  log,
  consumeRateLimit,
  getClientIp,
} from './core/utils'
import { RATE_LIMIT_MAX } from './core/constants'

// Import routes
import { apiRoutes } from './routes'

const allowedOrigin = env.ALLOWED_ORIGINS

const CLIENT_ERROR_CODES = new Set<unknown>(['VALIDATION', 'PARSE', 'NOT_FOUND', 'INVALID_COOKIE_SIGNATURE', 'INVALID_FILE_TYPE'])

const health = () => ({
  status: 'ok',
  uptimeSeconds: Math.floor(process.uptime()),
})

const ready = async ({ set }: { set: { status?: number | string } }) => {
  try {
    await db.execute(sql`select 1`)
    return { status: 'ready' }
  } catch (error) {
    log('error', 'readiness.failed', {
      message: error instanceof Error ? error.message : 'Database unavailable.',
    })
    set.status = 503
    return {
      status: 'not_ready',
      error: 'Database unavailable.',
    }
  }
}

export const createApp = (options?: ConstructorParameters<typeof Elysia>[0]) => new Elysia(options)
  .derive(({ request, set }) => {
    const requestId = crypto.randomUUID()
    set.headers ??= {}
    set.headers['X-Request-Id'] = requestId
    set.headers['X-Content-Type-Options'] = 'nosniff'
    set.headers['X-Frame-Options'] = 'DENY'
    set.headers['Referrer-Policy'] = 'no-referrer'
    set.headers['Permissions-Policy'] = 'camera=(), microphone=(), geolocation=()'
    set.headers['Content-Security-Policy'] = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    return { requestId, requestStartedAt: Date.now(), requestPath: new URL(request.url).pathname }
  })
  .onAfterHandle(({ request, set, requestId, requestStartedAt, requestPath }) => {
    // Vercel's CDN keeps whatever encoding Cloudflare sent the first visitor (often zstd) and serves it to every
    // browser, and Safari can't decode zstd. no-transform stops Cloudflare compressing edge-cacheable responses.
    const cacheControl = set.headers?.['Cache-Control']
    if (typeof cacheControl === 'string' && cacheControl.includes('s-maxage')) {
      set.headers['Cache-Control'] = `${cacheControl}, no-transform`
    }
    log('info', 'request.completed', {
      requestId,
      method: request.method,
      path: requestPath,
      status: Number(set.status ?? 200),
      durationMs: Date.now() - requestStartedAt,
    })
  })
  .onError(({ code, error, request, requestId, requestPath, set }) => {
    // Elysia would otherwise send the thrown message as the body, exposing database and upstream error details.
    // Its `code` comes from the error itself (Postgres SQLSTATEs, ECONNREFUSED), so only its own client errors pass.
    const unexpected = typeof code !== 'number' && !CLIENT_ERROR_CODES.has(code)
    if (unexpected && !(Number(set.status) >= 400)) set.status = 500
    log('error', 'request.failed', {
      requestId,
      code,
      message: error instanceof Error ? error.message : 'Unknown error',
      method: request.method,
      path: requestPath,
      status: Number(set.status ?? 500),
    })
    if (unexpected) return { error: 'Something went wrong. Please try again.', requestId }
  })
  .use(
    cors({
      origin: allowedOrigin,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    }),
  )
  .mount(auth.handler)
  .derive(({ request }) => ({ clientIp: getClientIp(request) }))
  .onBeforeHandle(({ set, clientIp }) => {
    const rateLimit = consumeRateLimit(clientIp)
    set.headers ??= {}
    set.headers['X-RateLimit-Limit'] = `${RATE_LIMIT_MAX}`
    set.headers['X-RateLimit-Remaining'] = `${rateLimit.remaining}`

    if (!rateLimit.allowed) {
      set.status = 429
      set.headers['Retry-After'] = `${rateLimit.retryAfter}`
      return { error: 'Too many requests. Please try again soon.' }
    }
  })
  .get('/', () => ({
    status: 'ok',
    message: 'Musico API proxy is running.',
  }))
  .get('/health', health)
  .get('/api/health', health)
  .get('/api/sign-in-options', () => ({ google: Boolean(env.GOOGLE_OAUTH) }))
  .get('/ready', ready)
  .get('/api/ready', ready)
  .use(apiRoutes)

export { env } from './core/env'
export { log } from './core/utils'
export const app = createApp()
