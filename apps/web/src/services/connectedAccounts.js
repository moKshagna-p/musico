// Shared by web and Expo. Keep provider tokens and passwords out of the query cache.
export const readAccounts = async (client, userId) => {
  const { data, error } = await client.listAccounts()
  if (error || !Array.isArray(data) || !data.length || data.some(account => account.userId !== userId)) {
    throw new Error('Could not load sign-in methods.')
  }
  return {
    google: data.some(account => account.providerId === 'google'),
    password: data.some(account => account.providerId === 'credential'),
  }
}

export const changeAccount = async (client, action, origin, password = '') => {
  let result
  if (action === 'connect') {
    result = await client.linkSocial({ provider: 'google', callbackURL: origin + '/profile', errorCallbackURL: origin + '/settings' })
  } else if (action === 'disconnect') {
    result = await client.unlinkAccount({ providerId: 'google' })
  } else {
    if (password.length < 8 || password.length > 128) throw new Error('Use 8 to 128 characters for your password.')
    result = await client.$fetch('/add-password', { method: 'POST', body: { newPassword: password } })
  }
  if (result.error) {
    if ([401, 403].includes(result.error.status)) throw new Error('Sign out and sign back in before changing sign-in methods.')
    throw new Error(result.error.message || 'Could not update sign-in methods.')
  }
}
