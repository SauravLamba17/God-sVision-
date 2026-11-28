/**
 * The URL if it is an absolute http(s) URL, else ''. Every link that comes from
 * a third-party feed (RSS, Atom, NewsAPI, HN, Reddit, USGS) passes through this
 * before it is cached or rendered as an href — a `javascript:` or `data:` link in
 * a feed would otherwise run on our origin when clicked (the script CSP is
 * report-only). '' is what callers already used for "no link".
 */
export function safeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    const u = new URL(raw.trim())
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''
  } catch {
    return '' // relative or malformed
  }
}
