import { router } from 'expo-router'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { View } from 'react-native'

import { api, authClient } from '@/lib/api'
import { changeAccount, readAccounts } from '../../../web/src/services/connectedAccounts.js'
import { Field, Muted, T } from './kit'
import { GhostButton } from './profile'

export const ConnectedAccounts = ({ user }: { user: { id: string; email: string } }) => {
  const accounts = useQuery({ queryKey: ['accounts', user.id], queryFn: () => readAccounts(authClient, user.id), retry: false })
  const options = useQuery({ queryKey: ['sign-in-options'], queryFn: () => api<{ google: boolean }>('/api/sign-in-options'), retry: false })
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const update = async (action: 'connect' | 'disconnect' | 'password') => {
    setBusy(true)
    setMessage('')
    try {
      await changeAccount(authClient, action, '', password)
      setPassword('')
      const refreshed = await accounts.refetch()
      if (action === 'connect' && refreshed.data?.google) router.dismissTo('/profile')
      else if (action === 'connect') {
        setMessage('Google was not connected. Choose the Google account with the same email.')
      }
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const methods = accounts.data
  return (
    <View style={{ gap: 16 }}>
      <T style={{ fontSize: 20 }}>Connected Accounts</T>
      <Muted>{user.email}</Muted>
      {accounts.isError ? <GhostButton label="Retry loading sign-in methods" onPress={() => accounts.refetch()} /> :
        !methods ? <Muted>Loading sign-in methods…</Muted> : (
          <>
            <T>Google · {methods.google ? 'Connected' : 'Not connected'}</T>
            {methods.google && methods.password ? <GhostButton label="Disconnect Google" disabled={busy} onPress={() => update('disconnect')} /> : null}
            {!methods.google && options.data?.google ? <GhostButton label="Connect Google" disabled={busy} onPress={() => update('connect')} /> : null}
            {!methods.google && options.isError ? <GhostButton label="Retry Google availability" onPress={() => options.refetch()} /> : null}
            {methods.password ? <T>Email and password · Enabled</T> : (
              <>
                <Field label="New password" autoComplete="new-password" secureTextEntry value={password} onChangeText={setPassword} />
                <Muted>Add a password before disconnecting Google.</Muted>
                <GhostButton label="Add password" disabled={busy} onPress={() => update('password')} />
              </>
            )}
          </>
        )}
      {message ? <T accessibilityLiveRegion="polite">{message}</T> : null}
    </View>
  )
}
