/**
 * Web Push endpoints we will store and POST to. The server sends a request to
 * whatever endpoint a subscription names, so an arbitrary https URL turned
 * /api/push/subscribe into a blind SSRF. Only the browser vendors' push
 * services are accepted:
 *   Chrome / Chromium / Opera / Samsung  fcm.googleapis.com (legacy android.googleapis.com)
 *   Firefox                              *.push.services.mozilla.com
 *   Safari (macOS 13+ / iOS 16.4+)       *.push.apple.com
 *   Edge (Windows)                       *.notify.windows.com
 */
const EXACT = new Set(['fcm.googleapis.com', 'android.googleapis.com'])
const SUFFIXES = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com']

export function isKnownPushEndpoint(endpoint: string): boolean {
  let u: URL
  try { u = new URL(endpoint) } catch { return false }
  if (u.protocol !== 'https:' || u.port !== '' || u.username || u.password) return false
  const host = u.hostname.toLowerCase()
  return EXACT.has(host) || SUFFIXES.some(s => host.endsWith(s))
}
