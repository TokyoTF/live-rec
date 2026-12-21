/**
 * Auto-detect provider and nametag from a URL or plain text input.
 */
import { getDOMAIN_TO_PROVIDER } from './store.js'

/**
 * Parse user input — could be a full URL or just a nametag.
 *
 * @param {string} input - URL like "https://chaturbate.com/modelname" or plain "modelname"
 * @returns {{ provider: string|null, nametag: string, isUrl: boolean }}
 */
export function parseStreamInput(input) {
  const trimmed = input.trim()

  // Try parsing as URL
  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
    const hostname = url.hostname.replace(/^www\./, '')

    // Check if hostname matches a known provider (plus domain aliases
    // the provider config doesn't list, e.g. bongacams.net)
    const domainMap = { ...getDOMAIN_TO_PROVIDER(), 'bongacams.net': 'bongacams' }
    for (const [domain, provider] of Object.entries(domainMap)) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        // Extract nametag from path. Profile URLs may be prefixed with a
        // locale segment (e.g. camsoda.com/es/<name>, stripchat.com/es/<name>)
        // or a keyword segment (e.g. /model/<name>). Skip those, then the
        // nametag is the next segment. A lone segment is always the nametag
        // (even if it looks like a locale code).
        const LOCALE_RE = /^[a-z]{2,3}(-[a-z]{2,4})?$/i
        const KEYWORDS = new Set([
          'model',
          'models',
          'user',
          'users',
          'member',
          'members',
          'profile',
          'channel',
          'live',
          'cam',
          'performer',
          'broadcast'
        ])
        let segs = url.pathname
          .split('/')
          .filter(Boolean)
          .map((s) => {
            try {
              return decodeURIComponent(s)
            } catch {
              return s
            }
          })

        while (segs.length > 1 && LOCALE_RE.test(segs[0])) segs.shift()

        let nametag = ''
        if (segs.length && KEYWORDS.has(segs[0].toLowerCase())) {
          nametag = segs[1] || ''
        } else {
          nametag = segs[0] || ''
        }

        return { provider, nametag, isUrl: true }
      }
    }
  } catch {
    // Not a valid URL, treat as plain nametag
  }

  // Plain text — treat as nametag, provider must be selected manually
  return { provider: null, nametag: trimmed, isUrl: false }
}
