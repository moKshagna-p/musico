import { useQueryClient } from '@tanstack/react-query'
import { Redirect, router } from 'expo-router'
import { View } from 'react-native'

import { authClient } from '@/lib/api'
import { useAuth } from '@/lib/state'
import { ConnectedAccounts } from '@/ui/ConnectedAccounts'
import { Display } from '@/ui/kit'
import { GhostButton } from '@/ui/profile'
import { Screen } from '@/ui/Screen'

export default function Settings() {
  const { user, isPending } = useAuth()
  const queryClient = useQueryClient()
  if (isPending) return null
  if (!user) return <Redirect href="/auth" />

  const signOut = async () => {
    await authClient.signOut()
    queryClient.clear()
  }

  return (
    <Screen>
      <View style={{ paddingTop: 20, gap: 24 }}>
        <View style={{ alignSelf: 'flex-start' }}>
          <GhostButton label="Profile" icon="arrow-left" onPress={() => router.dismissTo('/profile')} />
        </View>
        <Display size={44}>Settings</Display>
        <ConnectedAccounts key={user.id} user={user} />
        <GhostButton label="Sign Out" icon="log-out" onPress={signOut} />
      </View>
    </Screen>
  )
}
