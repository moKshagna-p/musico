export const requestReset = async (client, email) => {
  const address = email.trim()
  if (!address) return 'Enter your email address.'
  try {
    const { error } = await client.requestPasswordReset({ email: address })
    if (!error) return null
    if (error.status === 429) return 'Too many attempts. Wait a minute and try again.'
    if (error.code === 'RESET_PASSWORD_DISABLED') return 'Password reset email is unavailable right now.'
    if (error.status === 400) return 'Enter a valid email address.'
  } catch {
    // Network errors have no API response.
  }
  return 'Could not request a reset link. Please try again.'
}

export const resetNotice = 'If this email is eligible, a reset link will arrive shortly. It expires in 15 minutes.'
