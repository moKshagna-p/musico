import { Tabs } from 'expo-router/js-tabs'

import { colors } from '@/ui/theme'

// The dock's pages are tabs, so each stays mounted once visited: switching back is instant and keeps its scroll.
// The Dock in the root layout is the only tab bar. Album, profile and list pages push above the tabs.
export default function TabsLayout() {
  return (
    <Tabs tabBar={() => null} screenOptions={{ headerShown: false, animation: 'fade', sceneStyle: { backgroundColor: colors.canvas } }}>
      <Tabs.Screen name="index" />
      <Tabs.Screen name="discover" />
      <Tabs.Screen name="feed" />
      <Tabs.Screen name="profile" />
    </Tabs>
  )
}
