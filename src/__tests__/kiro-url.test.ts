import { expect, test } from 'bun:test'
import { isKiroHost, resolveKiroUrl } from '../core/request/kiro-url.js'

const classic = 'https://q.us-east-1.amazonaws.com/chat/completions'
const runtime = 'https://runtime.eu-central-1.kiro.dev/chat/completions?stream=true'

test('recognizes both Kiro hosts and unwraps the upstream URL in a proxy path', () => {
  expect(isKiroHost('Q.US-EAST-1.AMAZONAWS.COM:8443')).toBe(true)
  expect(resolveKiroUrl(classic)).toBe(classic)
  expect(resolveKiroUrl(runtime)).toBe(runtime)
  expect(resolveKiroUrl(`http://127.0.0.1:18789/bili/${runtime}`)).toBe(runtime)
})

test.each([
  'https://q.us-east-1.amazonaws.com.example.org/chat',
  'https://q.us-east-1.amazonaws.com@proxy.example.org/chat',
  'https://user:secret@q.us-east-1.amazonaws.com/chat',
  `https://proxy.example.org?upstream=${classic}`,
  `https://proxy.example.org#${classic}`,
  'ftp://q.us-east-1.amazonaws.com/chat',
  'not a URL'
])('does not dispatch %s to Kiro', (url) => {
  expect(resolveKiroUrl(url)).toBeNull()
})
