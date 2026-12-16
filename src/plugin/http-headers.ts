/** Tell Kiro not to retain request content for service improvement. */
export function kiroHeaders(profileArn?: string): Record<string, string> {
  return {
    'x-amzn-kiro-agent-mode': 'vibe',
    'x-amzn-codewhisperer-optout': 'true',
    ...(profileArn ? { 'x-amzn-kiro-profile-arn': profileArn } : {})
  }
}
