import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, mock, test } from 'bun:test'
import { act, createElement } from 'react'
import { create } from 'react-test-renderer'
import { resetNotice } from '../../../web/src/services/passwordReset.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const user = { id: '1', email: 'listener@example.com' }
const session = { user: null, isPending: false }
const router = { replace: mock(), dismissTo: mock() }
const client = {
  signIn: { social: mock(), email: mock(async () => ({})) },
  getSession: async () => ({ data: session }),
  requestPasswordReset: mock(async () => ({})),
  listAccounts: mock(),
  linkSocial: mock(async () => ({})),
  signOut: mock(async () => ({})),
}
const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } })
const accountKey = ['accounts', user.id]
const screenTree = screen => createElement(QueryClientProvider, { client: cache }, createElement(screen))
mock.module('@/lib/api', () => ({ authClient: client, api: async () => ({ google: true }), updateProfile: mock() }))
mock.module('@/lib/state', () => ({ useAuth: () => session }))
mock.module('@/lib/username', () => ({ useUsernameStatus: () => ({}), cleanUsername: mock(), STATUS_TEXT: {} }))
mock.module('expo-router', () => ({ router, Redirect: 'Redirect' }))
mock.module('react-native', () => ({ View: 'View', Pressable: 'Pressable', StyleSheet: { create: s => s } }))
const animation = { duration: () => animation, easing: () => animation }
mock.module('react-native-reanimated', () => ({
  default: { View: 'View' }, FadeInDown: animation, FadeOut: animation, LinearTransition: animation,
  useAnimatedStyle: mock(), withSpring: mock(),
}))
mock.module('@/ui/theme', () => ({ colors: {}, easeOut: mock() }))
mock.module('@/ui/Screen', () => ({ Screen: 'Screen' }))
mock.module('@/ui/profile', () => ({ GhostButton: 'Button', Sheet: 'Sheet' }))
mock.module('@/ui/kit', () => ({ Display: 'Display', Field: 'Field', Muted: 'Muted', Press: 'Press', T: 'T' }))

const { default: Auth } = await import('../app/auth')
const { default: Settings } = await import('../app/settings')
let tree
async function render(screen) {
  cache.setQueryData(['sign-in-options'], { google: true })
  await act(() => { tree = create(screenTree(screen)) })
}
const button = label => tree.root.findByProps({ label })
const press = node => act(async () => { await node.props.onPress() })
afterEach(async () => {
  await act(() => tree?.unmount())
  cache.clear()
  session.user = null
  mock.clearAllMocks()
})

test('password fallback after incomplete Google sign-in opens Settings', async () => {
  await render(Auth)
  client.signIn.social.mockResolvedValueOnce({ error: {} })
  await press(tree.root.findByProps({ children: 'Continue with Google' }).parent)
  await act(() => button('Password').props.onSubmitEditing())
  expect(router.replace).toHaveBeenCalledWith('/settings')
})

test('successful Google retry clears the previous linking prompt', async () => {
  await render(Auth)
  client.signIn.social.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
    session.user = user
    return {}
  })
  const google = tree.root.findByProps({ children: 'Continue with Google' }).parent
  await press(google)
  expect(tree.root.findAllByType('T').some(node => String(node.props.children).includes('Connect Google'))).toBe(true)
  await press(google)
  expect(router.replace).toHaveBeenCalledWith('/')
  expect(router.replace).not.toHaveBeenCalledWith('/settings')
})

test('reset sheet submits a trimmed email and hides the send button after success', async () => {
  await render(Auth)
  await press(tree.root.findByProps({ children: 'Forgot password?' }).parent)
  const sheet = tree.root.findByType('Sheet')
  expect(sheet.props.visible).toBe(true)
  await act(() => sheet.findByType('Field').props.onChangeText(' ' + user.email + ' '))
  await press(button('Send reset link'))
  expect(client.requestPasswordReset).toHaveBeenCalledWith({ email: user.email })
  expect(sheet.findByType('T').props.children).toBe(resetNotice)
  expect(sheet.findAllByProps({ label: 'Send reset link' })).toHaveLength(0)
})

test('Settings redirects signed-out users and clears cached data on sign-out', async () => {
  await render(Settings)
  expect(tree.root.findByType('Redirect').props.href).toBe('/auth')
  session.user = user
  cache.setQueryData(accountKey, { google: true, password: true })
  await act(() => tree.update(screenTree(Settings)))
  await press(button('Sign Out'))
  expect(client.signOut).toHaveBeenCalledTimes(1)
  expect(cache.getQueryCache().getAll()).toHaveLength(0)
})

test('Google linking returns to Profile only after confirming the connection', async () => {
  session.user = user
  cache.setQueryData(accountKey, { google: false, password: true })
  const credential = { providerId: 'credential', userId: user.id }
  client.listAccounts.mockResolvedValueOnce({ data: [credential] })
    .mockResolvedValueOnce({ data: [credential, { providerId: 'google', userId: user.id }] })
  await render(Settings)
  await press(button('Connect Google'))
  expect(router.dismissTo).not.toHaveBeenCalled()
  await press(button('Connect Google'))
  expect(client.linkSocial).toHaveBeenCalledWith({ provider: 'google', callbackURL: '/profile', errorCallbackURL: '/settings' })
  expect(router.dismissTo).toHaveBeenCalledWith('/profile')
})

test('Google-only users must add a password before disconnecting', async () => {
  session.user = user
  cache.setQueryData(accountKey, { google: true, password: false })
  await render(Settings)
  expect(tree.root.findAllByProps({ label: 'Disconnect Google' })).toHaveLength(0)
  expect(button('New password').props.secureTextEntry).toBe(true)
})
