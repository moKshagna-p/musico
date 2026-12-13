import { SchibstedGrotesk_400Regular } from '@expo-google-fonts/schibsted-grotesk/400Regular'
import { SchibstedGrotesk_500Medium } from '@expo-google-fonts/schibsted-grotesk/500Medium'
import { SchibstedGrotesk_600SemiBold } from '@expo-google-fonts/schibsted-grotesk/600SemiBold'
import { SchibstedGrotesk_700Bold } from '@expo-google-fonts/schibsted-grotesk/700Bold'
import { useFonts } from 'expo-font'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DarkTheme, Stack, ThemeProvider, usePathname } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { StatusBar } from 'expo-status-bar'
import { useEffect } from 'react'
import { View } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { KeyboardProvider } from 'react-native-keyboard-controller'

import { homeSectionsQuery } from '@/lib/api'
import { MeProvider } from '@/lib/state'
import { Dock } from '@/ui/Dock'
import { MorphLayer } from '@/ui/morph'
import { colors } from '@/ui/theme'

void SplashScreen.preventAutoHideAsync()

// Same cache policy as the web (main.jsx).
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 1000 * 60 * 5, gcTime: 1000 * 60 * 60, retry: 1 } },
})

const theme = { ...DarkTheme, colors: { ...DarkTheme.colors, background: colors.canvas, card: colors.canvas, text: colors.paper, primary: colors.paper } }

export default function RootLayout() {
  const pathname = usePathname()
  const [fontsLoaded] = useFonts({
    SchibstedGrotesk_400Regular,
    SchibstedGrotesk_500Medium,
    SchibstedGrotesk_600SemiBold,
    SchibstedGrotesk_700Bold,
  })
  // Start the chart during font loading. Home joins this request when the navigator mounts.
  useEffect(() => {
    if (!fontsLoaded && pathname === '/') void queryClient.prefetchQuery(homeSectionsQuery)
  }, [fontsLoaded, pathname])
  useEffect(() => {
    if (fontsLoaded) void SplashScreen.hideAsync()
  }, [fontsLoaded])
  if (!fontsLoaded) return null

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.canvas }}>
      <KeyboardProvider>
        <QueryClientProvider client={queryClient}>
          <MeProvider>
            <ThemeProvider value={theme}>
              <StatusBar style="light" />
              <View style={{ flex: 1 }}>
                {/* Pages fade through like the web's, so the flying cover is the only thing that moves across them. */}
                <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.canvas }, animation: 'fade', animationDuration: 250 }} />
                <Dock />
                <MorphLayer />
              </View>
            </ThemeProvider>
          </MeProvider>
        </QueryClientProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  )
}
