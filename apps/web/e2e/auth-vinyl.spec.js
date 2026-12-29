import { expect, test } from '@playwright/test'

import { albumCatalog, installApiMocks } from './support/mockApi'

test('the sign-in record spins through albums by drag and keyboard', async ({ page }) => {
  await installApiMocks(page)
  await page.goto('/auth')
  const record = page.getByRole('slider', { name: 'Spin the record to browse albums' })
  await expect(page.getByRole('link', { name: new RegExp(albumCatalog[0].name) })).toBeVisible()

  // Drag a quarter turn clockwise and hold before letting go, so there is no flick: one album along.
  const box = await record.boundingBox()
  expect(box).not.toBeNull()
  const [cx, cy, r] = [box.x + box.width / 2, box.y + box.height / 2, box.width * 0.4]
  await page.mouse.move(cx + r, cy)
  await page.mouse.down()
  for (let deg = 10; deg <= 90; deg += 10) {
    const rad = (deg * Math.PI) / 180
    await page.mouse.move(cx + r * Math.cos(rad), cy + r * Math.sin(rad))
  }
  await page.waitForTimeout(150)
  await page.mouse.up()
  await expect(record).toHaveAttribute('aria-valuenow', '2')
  await expect(page.getByRole('link', { name: new RegExp(albumCatalog[1].name) })).toBeVisible()

  await record.press('ArrowRight')
  await expect(record).toHaveAttribute('aria-valuenow', '3')
  await record.press('ArrowLeft')
  await record.press('ArrowLeft')
  await expect(record).toHaveAttribute('aria-valuenow', '1')
})

test.describe('touch ownership', () => {
  test.use({ hasTouch: true, reducedMotion: 'reduce' })

  for (const ending of ['cancel', 'lost capture']) {
    test(`only the first pointer controls the record and ${ending} ends its drag`, async ({ page, context }) => {
      await installApiMocks(page)
      await page.goto('/auth')
      const record = page.getByRole('slider', { name: 'Spin the record to browse albums' })
      await expect(record).toHaveAttribute('aria-valuemax', String(albumCatalog.length))
      const box = await record.boundingBox()
      expect(box).not.toBeNull()
      const point = (id, degrees) => ({
        id,
        x: box.x + box.width / 2 + box.width * 0.4 * Math.cos(degrees * Math.PI / 180),
        y: box.y + box.height / 2 + box.height * 0.4 * Math.sin(degrees * Math.PI / 180),
      })
      await record.evaluate((element) => element.addEventListener('pointerdown', (event) => {
        element.dataset.firstPointer = String(event.pointerId)
      }, { once: true }))
      const touch = await context.newCDPSession(page)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 0)] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 0), point(2, 180)] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 30), point(2, 120)] })
      await expect(record).toHaveAttribute('aria-valuenow', '1')
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 30)] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 90)] })
      await expect(record).toHaveAttribute('aria-valuenow', '2')

      if (ending === 'lost capture') {
        await record.evaluate((element) => element.releasePointerCapture(Number(element.dataset.firstPointer)))
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 160)] })
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
      await page.waitForTimeout(150)
      await expect(record).toHaveAttribute('aria-valuenow', '2')
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(3, 0)] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(3, 100)] })
      await expect(record).toHaveAttribute('aria-valuenow', '1')
      await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    })
  }
})

test('the record only mounts and loads albums while its column is visible', async ({ page }) => {
  await page.setViewportSize({ width: 767, height: 900 })
  await page.addInitScript(() => {
    const NativeImage = window.Image
    window.vinylImageWarms = 0
    window.Image = class extends NativeImage {
      constructor(...args) {
        super(...args)
        window.vinylImageWarms += 1
      }
    }
  })
  const homeRequests = []
  const albumImages = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/home') homeRequests.push(request.url())
    if (albumCatalog.some((album) => album.cover === request.url())) albumImages.push(request.url())
  })
  await installApiMocks(page)
  await page.goto('/auth')
  await expect(page.getByRole('heading', { name: 'Sign In', exact: true })).toBeVisible()
  const record = page.getByRole('slider', { name: 'Spin the record to browse albums', includeHidden: true })
  await expect(record).toHaveCount(0)
  expect(homeRequests).toHaveLength(0)
  expect(albumImages).toHaveLength(0)
  expect(await page.evaluate(() => window.vinylImageWarms)).toBe(0)

  await page.setViewportSize({ width: 768, height: 900 })
  await expect(record).toBeVisible()
  await expect(record).toHaveAttribute('aria-valuemax', String(albumCatalog.length))
  await expect.poll(() => homeRequests.length).toBeGreaterThan(0)
  await expect.poll(() => page.evaluate(() => window.vinylImageWarms)).toBeGreaterThan(0)
  await page.setViewportSize({ width: 767, height: 900 })
  await expect(record).toHaveCount(0)
})

test('reduced motion keeps the idle label still while keyboard browsing works', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await installApiMocks(page)
  await page.goto('/auth')
  const record = page.getByRole('slider', { name: 'Spin the record to browse albums' })
  await expect(record).toHaveAttribute('aria-valuemax', String(albumCatalog.length))
  const rotation = () => record.locator(':scope > div').evaluate((element) => getComputedStyle(element).transform)
  const idle = await rotation()
  await page.waitForTimeout(200)
  expect(await rotation()).toBe(idle)
  await record.press('ArrowRight')
  await expect(record).toHaveAttribute('aria-valuenow', '2')
  await expect.poll(rotation).not.toBe(idle)
})

test('Google sign-in bypasses email fields and explains a matching unlinked account', async ({ page }) => {
  await installApiMocks(page)
  await page.route('**/api/sign-in-options', route => route.fulfill({ json: { google: true } }))
  await page.route('**/api/auth/sign-in/social', route => {
    const { provider, callbackURL, errorCallbackURL } = route.request().postDataJSON()
    const { origin } = new URL(page.url())
    expect(provider).toBe('google')
    expect(callbackURL).toBe(origin + '/')
    expect(errorCallbackURL).toBe(origin + '/auth')
    return route.fulfill({ json: { redirect: true, url: errorCallbackURL + '?error=account_not_linked' } })
  })
  await page.goto('/auth')
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await expect(page.getByText(/Sign in with your password/)).toBeVisible()
  let connected = false
  await page.route('**/api/auth/list-accounts*', route => route.fulfill({ json: [
    { userId: 'user-e2e', providerId: 'credential' },
    ...(connected ? [{ userId: 'user-e2e', providerId: 'google' }] : []),
  ] }))
  await page.route('**/api/auth/link-social', route => {
    const { provider, callbackURL } = route.request().postDataJSON()
    expect(provider).toBe('google')
    expect(callbackURL).toBe(new URL('/profile', page.url()).href)
    expect(route.request().postDataJSON().errorCallbackURL).toBe(new URL('/settings', page.url()).href)
    connected = true
    return route.fulfill({ json: { redirect: true, url: callbackURL } })
  })
  await page.route('**/api/auth/unlink-account', route => {
    expect(route.request().postDataJSON().providerId).toBe('google')
    connected = false
    return route.fulfill({ json: { status: true } })
  })
  await page.getByLabel('Email').fill('e2e@musico.dev')
  await page.getByLabel('Password').fill('password123')
  await page.locator('form').getByRole('button', { name: 'Sign In' }).click()
  await page.getByRole('button', { name: 'Connect Google', exact: true }).click()
  await expect(page).toHaveURL('/profile')
  await expect(page.getByRole('heading', { name: 'Connected Accounts' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page).toHaveURL('/settings')
  await page.getByRole('button', { name: 'Disconnect Google' }).click()
  await expect(page.getByText('Google disconnected.')).toBeVisible()
  await expect(page.getByText('Email and password · Enabled')).toBeVisible()
})

test('forgot password requests an email and handles expired and valid links without retaining the token in the URL', async ({ page }) => {
  await installApiMocks(page)
  await page.route('**/api/auth/request-password-reset', route => {
    expect(route.request().postDataJSON()).toEqual({ email: 'listener@example.org' })
    return route.fulfill({ json: { status: true } })
  })
  await page.route('**/api/auth/reset-password', route => {
    const { token, newPassword } = route.request().postDataJSON()
    expect(newPassword).toBe('new password')
    return token === 'expired'
      ? route.fulfill({ status: 400, json: { code: 'INVALID_TOKEN' } })
      : route.fulfill({ json: { status: token === 'valid' } })
  })
  await page.goto('/auth')
  await page.getByRole('link', { name: 'Forgot password?' }).click()
  await page.getByLabel('Email', { exact: true }).fill('listener@example.org')
  await page.getByRole('button', { name: 'Send reset link' }).click()
  await expect(page.getByText(/If this email is eligible/)).toBeVisible()
  for (const token of ['expired', 'valid']) {
    await page.goto('/reset-password#token=' + token)
    await expect(page).toHaveURL('/reset-password')
    await page.getByLabel('New password', { exact: true }).fill('new password')
    await page.getByRole('button', { name: 'Show new password' }).click()
    await expect(page.getByLabel('New password', { exact: true })).toHaveAttribute('type', 'text')
    await expect(page.getByLabel('Confirm password')).toHaveAttribute('type', 'password')
    await page.getByLabel('Confirm password').fill('different password')
    await page.getByRole('button', { name: 'Update password' }).click()
    await expect(page.getByRole('alert')).toHaveText('Passwords do not match.')
    await page.getByLabel('Confirm password').fill('new password')
    await page.getByRole('button', { name: 'Update password' }).click()
    if (token === 'expired') await expect(page.getByText(/invalid, expired or already used/)).toBeVisible()
  }
  await expect(page.getByText(/Password updated/)).toBeVisible()
  await page.getByRole('link', { name: 'Back to sign in' }).click()
  await expect(page).toHaveURL('/auth')
})
