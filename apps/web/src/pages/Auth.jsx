import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'

import PageTransition from '../components/ui/PageTransition.jsx'
import PasswordField from '../components/ui/PasswordField.jsx'
import SpinVinyl from '../components/ui/SpinVinyl.jsx'
import { AuthPageSkeleton } from '../components/ui/PageLoadingState.jsx'
import { useAuth } from '../hooks/useAuth.js'
import { USERNAME_STATUS_TEXT, cleanUsername, useUsernameStatus } from '../hooks/useUsernameStatus.js'
import api from '../services/apiClient.js'
import { authClient } from '../services/authClient.js'
import { updateMyProfile } from '../services/socialService.js'

const Auth = () => {
  const navigate = useNavigate()
  const { user, signInWithEmail, signUpWithEmail, refreshSession, isPending } = useAuth()

  const [mode, setMode] = useState('sign-in')
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const { status: usernameStatus, retry: retryUsernameCheck } = useUsernameStatus(mode === 'sign-up' ? username : '')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const { data: options } = useQuery({
    queryKey: ['sign-in-options'],
    queryFn: () => api.get('/api/sign-in-options'),
    retry: false,
  })
  const [googlePending, setGooglePending] = useState(false)
  const [code] = useState(() => new URLSearchParams(window.location.search).get('error'))
  const destination = mode === 'sign-in' && code === 'account_not_linked'
    ? '/settings' : '/'
  const [error, setError] = useState(() => {
    if (code === 'account_not_linked') return 'Sign in with your password, then choose Connect Google to use either sign-in method.'
    return code ? 'Google sign-in was not completed. Please try again.' : ''
  })
  const [showVinyl, setShowVinyl] = useState(() => window.matchMedia('(min-width: 768px)').matches)

  useEffect(() => {
    const media = window.matchMedia('(min-width: 768px)')
    const handleChange = (event) => setShowVinyl(event.matches)
    media.addEventListener('change', handleChange)
    return () => media.removeEventListener('change', handleChange)
  }, [])

  const title = useMemo(() => (mode === 'sign-in' ? 'Sign In' : 'Create Account'), [mode])
  const submitLabel = useMemo(
    () => (submitting ? (mode === 'sign-in' ? 'Signing In…' : 'Creating Account…') : title),
    [submitting, mode, title],
  )

  useEffect(() => {
    if (!isPending && user) {
      navigate(destination, { replace: true })
    }
  }, [isPending, user, navigate, destination])

  const signInWithGoogle = async () => {
    setError('')
    setGooglePending(true)
    try {
      const { error } = await authClient.signIn.social({
        provider: 'google',
        callbackURL: window.location.origin + '/',
        errorCallbackURL: window.location.origin + '/auth',
      })
      if (error) throw error
      window.localStorage.setItem('musico:last-activity-at', String(Date.now()))
    } catch {
      setError('Could not start Google sign-in. Please try again.')
      setGooglePending(false)
    }
  }

  const onSubmit = async (event) => {
    event.preventDefault()
    if (googlePending || submitting) return
    setError('')
    if (mode === 'sign-up' && usernameStatus !== 'available') {
      setError(usernameStatus === 'error' ? USERNAME_STATUS_TEXT.error : usernameStatus === 'checking' ? 'Still checking that username…' : 'Pick an available username.')
      return
    }
    setSubmitting(true)

    const payload = {
      email: email.trim(),
      password,
    }

    try {
      const result =
        mode === 'sign-in'
          ? await signInWithEmail(payload)
          : await signUpWithEmail({
              ...payload,
              name: name.trim() || username,
            })

      if (result?.error) {
        if (result.error.code === 'MAXIMUM_SESSIONS_REACHED') {
          setError('Try logging out in other account.')
        } else {
          setError(result.error.message ?? 'Unable to authenticate. Please try again.')
        }
        return
      }

      window.localStorage.setItem('musico:last-activity-at', String(Date.now()))
      const authUser = result?.data?.user
      const sessionResult = await refreshSession({ attempts: authUser ? 2 : 5, delayMs: 220 })
      if (!authUser && !sessionResult?.data?.user) {
        setError('Authentication succeeded, but the session is taking longer than expected. Refresh and try again.')
        return
      }

      // If someone grabbed the name in the meantime, Profile still prompts for one.
      if (mode === 'sign-up') await updateMyProfile({ username }).catch(() => {})

      navigate(destination, { replace: true })
    } catch {
      setError('Unable to authenticate. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  if (isPending) {
    return (
      <PageTransition>
        <AuthPageSkeleton />
      </PageTransition>
    )
  }

  if (user) return null

  const tabClass = (active) =>
    `relative rounded-full px-3 py-2 text-sm transition-colors ${active ? 'text-black' : 'text-muted hover:text-paper'}`

  return (
    <PageTransition>
      <section className="relative mx-auto grid w-full max-w-5xl items-center gap-12 py-6 md:grid-cols-[1fr_minmax(0,26rem)] tablet:py-16">
        <div className="relative hidden md:block">
          {showVinyl && <SpinVinyl />}
        </div>

        <div>
          <h1 className="font-display text-5xl leading-none text-paper tablet:text-6xl">{title}</h1>
          <p className="mt-4 text-muted">
            {mode === 'sign-in' ? 'Welcome back. Your ratings, lists, and listening profile are waiting.' : 'Start rating records and building lists in under a minute.'}
          </p>

          <div className="relative mt-8 grid grid-cols-2 rounded-full border border-white/10 bg-white/[0.03] p-1">
            <span
              aria-hidden="true"
              className={`absolute inset-y-1 left-1 w-[calc(50%-0.25rem)] rounded-full bg-paper transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${mode === 'sign-up' ? 'translate-x-full' : ''}`}
            />
            <button
              type="button"
              onClick={() => {
                setMode('sign-in')
                setError('')
              }}
              className={tabClass(mode === 'sign-in')}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('sign-up')
                setError('')
              }}
              className={tabClass(mode === 'sign-up')}
            >
              Create Account
            </button>
          </div>

          <form onSubmit={onSubmit} className="mt-6 space-y-4">
            {mode === 'sign-up' && (
              <div>
                <label htmlFor="name" className="mb-1.5 block text-sm text-muted">
                  Name
                </label>
                <input
                  id="name"
                  name="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  autoComplete="name"
                  className="w-full rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3.5 text-paper placeholder:text-muted/70 outline-none transition focus:border-white/35 focus:bg-white/[0.05] focus-visible:outline-none"
                  placeholder="Your name"
                />
              </div>
            )}

            {mode === 'sign-up' && (
              <div>
                <label htmlFor="username" className="mb-1.5 block text-sm text-muted">
                  Username
                </label>
                <div className="relative">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-muted">@</span>
                  <input
                    id="username"
                    name="username"
                    required
                    value={username}
                    onChange={(event) => setUsername(cleanUsername(event.target.value))}
                    autoComplete="username"
                    spellCheck={false}
                    maxLength={24}
                    aria-describedby="username-status"
                    className="w-full rounded-2xl border border-white/10 bg-white/[0.03] py-3.5 pl-9 pr-4 text-paper placeholder:text-muted/70 outline-none transition focus:border-white/35 focus:bg-white/[0.05] focus-visible:outline-none"
                    placeholder="yourname"
                  />
                </div>
                <p
                  id="username-status"
                  aria-live="polite"
                  className={`mt-1.5 min-h-4 text-xs ${usernameStatus === 'available' ? 'text-green-400' : usernameStatus === 'checking' ? 'text-muted' : 'text-red-400'}`}
                >
                  {USERNAME_STATUS_TEXT[usernameStatus] ?? ''}
                  {usernameStatus === 'error' && (
                    <button type="button" onClick={() => retryUsernameCheck()} className="ml-2 underline">
                      Retry username check
                    </button>
                  )}
                </p>
              </div>
            )}

            <div>
              <label htmlFor="email" className="mb-1.5 block text-sm text-muted">
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
                spellCheck={false}
                className="w-full rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3.5 text-paper placeholder:text-muted/70 outline-none transition focus:border-white/35 focus:bg-white/[0.05] focus-visible:outline-none"
                placeholder="you@example.com"
              />
            </div>

            <PasswordField
              key={mode}
              label="Password"
              name="password"
              required
              value={password}
              onChange={event => setPassword(event.target.value)}
              autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
              placeholder="••••••••"
            />

            {mode === 'sign-in' && (
              <Link to="/reset-password" className="block text-right text-sm text-muted underline underline-offset-4 hover:text-paper">
                Forgot password?
              </Link>
            )}

            {error && (
              <p aria-live="polite" className="rounded-2xl border border-red-300/20 bg-red-400/[0.08] px-4 py-3 text-sm text-red-200">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting || googlePending}
              className="w-full rounded-full bg-paper px-4 py-3.5 text-sm font-medium text-black transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitLabel}
            </button>
          </form>
          {options?.google && (
            <button
              type="button"
              onClick={signInWithGoogle}
              disabled={submitting || googlePending}
              className="mt-3 w-full rounded-full border border-white/25 px-4 py-3.5 text-sm font-medium text-paper transition-colors hover:bg-white/10 disabled:opacity-60"
            >
              {googlePending ? 'Opening Google…' : 'Continue with Google'}
            </button>
          )}
        </div>
      </section>
    </PageTransition>
  )
}

export default Auth
