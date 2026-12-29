import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import PasswordField from '../components/ui/PasswordField.jsx'
import PageTransition from '../components/ui/PageTransition.jsx'
import { authClient } from '../services/authClient.js'
import { requestReset, resetNotice } from '../services/passwordReset.js'

const field = 'mt-2 block w-full rounded-2xl border border-white/15 bg-white/[0.03] px-4 py-3.5 text-paper focus:border-white/50'
const invalidLink = 'This link is invalid, expired or already used. Request a new link.'

export default function ResetPassword() {
  const [token, setToken] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const readLink = () => {
      if (!window.location.hash || window.location.pathname !== '/reset-password') return
      const value = new URLSearchParams(window.location.hash.slice(1)).get('token')
      window.history.replaceState(window.history.state, '', '/reset-password')
      setError(value ? '' : invalidLink)
      setNotice('')
      setToken(value)
    }
    readLink()
    window.addEventListener('hashchange', readLink)
    return () => window.removeEventListener('hashchange', readLink)
  }, [])

  const submit = async event => {
    event.preventDefault()
    if (busy) return
    setError('')
    setBusy(true)
    const fields = event.currentTarget.elements
    try {
      if (!token) {
        const issue = await requestReset(authClient, fields.email.value)
        if (issue) setError(issue)
        else setNotice(resetNotice)
        return
      }
      const newPassword = fields.newPassword.value
      if (newPassword !== fields.confirmPassword.value) {
        setError('Passwords do not match.')
        return
      }
      const result = await authClient.resetPassword({ token, newPassword })
      if (result.error?.code === 'INVALID_TOKEN') {
        setToken(null)
        setError(invalidLink)
      } else if (result.error) {
        setError('Could not reset your password. Please try again.')
      } else {
        setToken(null)
        setNotice('Password updated. Sign in again on your devices with your new password.')
      }
    } catch {
      setError('Could not reach Musico. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <PageTransition>
      <section className="mx-auto max-w-md py-12 text-paper tablet:py-24">
        <h1 className="font-display text-5xl">{token ? 'Choose a new password' : 'Reset password'}</h1>
        {notice ? <p role="status" className="mt-5 text-muted">{notice}</p> : (
          <form key={token ? 'reset' : 'request'} onSubmit={submit} className="mt-6 space-y-5">
            {token ? (
              <>
                <p className="text-muted">Use 8 to 128 characters. Changing your password signs you out on all devices.</p>
                <PasswordField label="New password" name="newPassword" autoComplete="new-password" minLength={8} maxLength={128} required />
                <PasswordField label="Confirm password" name="confirmPassword" autoComplete="new-password" minLength={8} maxLength={128} required />
              </>
            ) : (
              <>
                <p className="text-muted">Enter your account email to request a one-time reset link.</p>
                <label className="block text-sm">Email
                  <input className={field} name="email" type="email" autoComplete="email" required />
                </label>
              </>
            )}
            {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
            <button disabled={busy} className="w-full rounded-full bg-paper px-4 py-3.5 text-sm font-medium text-black disabled:opacity-60">
              {busy ? 'Please wait…' : token ? 'Update password' : 'Send reset link'}
            </button>
          </form>
        )}
        <Link reloadDocument className="mt-6 inline-block text-sm underline underline-offset-4" to="/auth">Back to sign in</Link>
      </section>
    </PageTransition>
  )
}
