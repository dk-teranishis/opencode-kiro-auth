import { expect, test } from 'bun:test'
import { redactSecrets } from '../plugin/redact'

test('redacts complete or truncated Kiro keys, even after an adjoining prefix', () => {
  expect(redactSecrets('prefix_ksk_aB3-ef_6 tail ksk_a1234567890b')).toBe(
    'prefix_[redacted] tail [redacted]'
  )
})
