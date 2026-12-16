const KIRO_HOST = /^(?:q\.[a-z0-9-]+\.amazonaws\.com|runtime\.[a-z0-9-]+\.kiro\.dev)$/i

export function isKiroHost(host: string): boolean {
  return typeof host === 'string' && KIRO_HOST.test(host.replace(/:\d+$/, ''))
}

export function resolveKiroUrl(url: string): string | null {
  let direct: URL
  try {
    direct = new URL(url)
  } catch {
    return null
  }
  if (!/^https?:$/.test(direct.protocol) || direct.username || direct.password) return null
  if (isKiroHost(direct.host)) return url
  // Some host plugins prepend a proxy path; a URL in the query is not a target.
  for (const match of direct.pathname.matchAll(/\/https?:\/\//gi)) {
    const upstream = direct.pathname.slice(match.index + 1) + direct.search + direct.hash
    try {
      const parsed = new URL(upstream)
      if (isKiroHost(parsed.host) && !parsed.username && !parsed.password) return upstream
    } catch {
      // There may be another absolute URL later in the path.
    }
  }
  return null
}
