import { describe, expect, mock, spyOn, test } from 'bun:test'
import type { TokenRefresher } from '../core/auth/token-refresher.js'
import type { AccountManager } from '../plugin/accounts.js'
import {
  formatWebSearchResults,
  kiroWebSearch,
  type WebSearchResult
} from '../plugin/web-search.js'

test('web search uses refreshed credentials and opts out of retention', async () => {
  const profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/test'
  const account = { profileArn, accessToken: 'stale' }
  const manager = {
    getCurrentOrNext: () => account,
    toAuthDetails: () => ({ access: account.accessToken, region: 'us-east-1', profileArn })
  } as unknown as AccountManager
  const refreshIfNeeded = mock(async () => {
    account.accessToken = 'fresh'
    return { account, shouldContinue: false }
  })
  const refresher = { refreshIfNeeded } as unknown as TokenRefresher
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer fresh')
        expect(headers.get('x-amzn-codewhisperer-optout')).toBe('true')
        return Response.json({ result: { content: [{ type: 'text', text: '{"results":[]}' }] } })
      },
      { preconnect: fetch.preconnect }
    )
  )
  try {
    expect(await kiroWebSearch(manager, 'example', refresher, () => {})).toEqual([])
    expect(refreshIfNeeded).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    fetchMock.mockRestore()
  }
})

describe('formatWebSearchResults', () => {
  test('returns a friendly message when there are no results', () => {
    expect(formatWebSearchResults([])).toBe('No results found.')
  })

  test('renders title as a markdown link with the URL', () => {
    const results: WebSearchResult[] = [
      { title: 'Servoy', url: 'https://servoy.com', snippet: 'Low-code platform' }
    ]
    const out = formatWebSearchResults(results)
    expect(out).toContain('[Servoy](https://servoy.com)')
    expect(out).toContain('Low-code platform')
  })

  test('includes domain and publish date when present', () => {
    const results: WebSearchResult[] = [
      {
        title: 'Node 24',
        url: 'https://nodejs.org',
        snippet: 'Release',
        domain: 'nodejs.org',
        publishedDate: Date.UTC(2026, 0, 15)
      }
    ]
    const out = formatWebSearchResults(results)
    expect(out).toContain('nodejs.org')
    expect(out).toContain('2026-01-15')
  })

  test('numbers multiple results in order', () => {
    const results: WebSearchResult[] = [
      { title: 'A', url: 'https://a.test', snippet: '' },
      { title: 'B', url: 'https://b.test', snippet: '' }
    ]
    const out = formatWebSearchResults(results)
    expect(out.indexOf('1. [A]')).toBeLessThan(out.indexOf('2. [B]'))
  })

  test('omits the meta line when neither domain nor date is present', () => {
    const results: WebSearchResult[] = [{ title: 'X', url: 'https://x.test', snippet: 'hi' }]
    const out = formatWebSearchResults(results)
    expect(out).toBe('1. [X](https://x.test)\n   hi')
  })
})
