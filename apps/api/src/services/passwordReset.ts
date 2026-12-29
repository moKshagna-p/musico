import { env } from '../core/env'

export const passwordResetOptions = () => {
  const apiKey = env.RESEND_API_KEY
  const recipient = env.RESEND_TEST_EMAIL?.toLowerCase()
  const origin = env.ALLOWED_ORIGINS[0]
  if (!apiKey || !recipient || !/^[^\s@,<>]+@[^\s@,<>]+$/.test(recipient) || !origin) return {}

  if (!URL.canParse(origin)) return {}
  const web = new URL(origin)
  if (web.protocol !== 'https:' && !(web.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(web.hostname))) return {}

  const send = async (token: string) => {
    // Keep the token out of HTTP request URLs, referrers and server logs.
    const link = new URL('/reset-password', web)
    link.hash = new URLSearchParams({ token }).toString()
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from: 'Musico <onboarding@resend.dev>',
        to: [recipient],
        subject: 'Reset your Musico password',
        text: `Use this link within 15 minutes to reset your Musico password:\n\n${link}\n\nIf you didn't request this, ignore this email. Your password will stay the same.`,
      }),
    })
    if (!response.ok) throw new Error(`Resend returned ${response.status}`)
  }

  return {
    resetPasswordTokenExpiresIn: 15 * 60,
    sendResetPassword: async ({ user, token }: { user: { email: string }; token: string }) => {
      if (user.email.toLowerCase() !== recipient) return
      // Don't expose account existence through provider latency or delivery errors.
      const work = send(token).catch(() => console.error('Password reset email delivery failed.'))
      if (!globalThis.Bun) (await import('cloudflare:workers')).waitUntil(work)
    },
  }
}
