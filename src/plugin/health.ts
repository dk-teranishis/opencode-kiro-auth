export function isPermanentError(reason?: string): boolean {
  if (!reason) return false
  return (
    reason.includes('Invalid refresh token') ||
    reason.includes('Invalid grant provided') ||
    reason.includes('invalid_grant') ||
    reason.includes('ExpiredTokenException') ||
    reason.includes('InvalidTokenException') ||
    reason.includes('ExpiredClientException') ||
    reason.includes('Client is expired') ||
    reason.includes('HTTP_401') ||
    reason.includes('Account Suspended')
  )
}

/** Server-side failures delivered after the SDK has received response headers. */
export function isTransientStreamError(reason?: string): boolean {
  return /model_temporarily_unavailable|temporarily unavailable|service (?:is )?unavailable|service_?unavailable|throttl|too many requests|slow down|try again later|internal_?server_?exception|modelstreamerror/i.test(
    reason ?? ''
  )
}
