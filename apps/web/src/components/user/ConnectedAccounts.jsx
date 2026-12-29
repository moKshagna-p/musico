import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import PasswordField from '../ui/PasswordField.jsx'
import api from '../../services/apiClient.js'
import { authClient } from '../../services/authClient.js'
import { changeAccount, readAccounts } from '../../services/connectedAccounts.js'

const button = 'rounded-full border border-white/20 px-4 py-2 text-sm text-paper hover:border-white/50 disabled:opacity-50'

export default function ConnectedAccounts({ user }) {
  const accounts = useQuery({ queryKey: ['accounts', user.id], queryFn: () => readAccounts(authClient, user.id), retry: false })
  const options = useQuery({ queryKey: ['sign-in-options'], queryFn: () => api.get('/api/sign-in-options'), retry: false })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(() => new URLSearchParams(window.location.search).has('error')
    ? 'Google was not connected. Choose the Google account with the same email.' : '')

  const update = async (action, password) => {
    setBusy(true)
    setMessage('')
    try {
      await changeAccount(authClient, action, window.location.origin, password)
      if (action === 'connect') return
      await accounts.refetch()
      setMessage(action === 'disconnect' ? 'Google disconnected.' : 'Password added.')
    } catch (error) {
      setMessage(error.message)
    }
    setBusy(false)
  }

  if (accounts.isError) return <button className={button} onClick={() => accounts.refetch()}>Retry loading sign-in methods</button>
  if (!accounts.data) return <p role="status">Loading sign-in methods…</p>
  const { google, password } = accounts.data

  return (
    <section className="mt-6 space-y-4 rounded-3xl border border-white/10 p-5 text-sm text-paper">
      <h2 className="font-display text-2xl">Connected Accounts</h2>
      <p className="break-all text-muted">{user.email}</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Google · {google ? 'Connected' : 'Not connected'}</span>
        {google && password && <button className={button} disabled={busy} onClick={() => update('disconnect')}>Disconnect Google</button>}
        {!google && options.data?.google && <button className={button} disabled={busy} onClick={() => update('connect')}>Connect Google</button>}
        {!google && options.isError && <button className={button} onClick={() => options.refetch()}>Retry Google availability</button>}
      </div>
      {password ? <p>Email and password · Enabled</p> : (
        <form className="space-y-3" onSubmit={event => {
          event.preventDefault()
          update('password', event.currentTarget.elements.newPassword.value)
        }}>
          <PasswordField label="New password" name="newPassword" autoComplete="new-password" required minLength={8} maxLength={128} />
          <p className="text-muted">Add a password before disconnecting Google.</p>
          <button className={button} disabled={busy}>Add password</button>
        </form>
      )}
      <p role="status">{message}</p>
    </section>
  )
}
