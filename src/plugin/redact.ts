export function redactSecrets(text: string): string {
  // No word boundary: a key can be joined to a prefix or truncated in a log.
  return text.replace(/ksk_[A-Za-z0-9_-]{8,}/g, '[redacted]')
}
