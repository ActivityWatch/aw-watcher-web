export type CaptureExclusions = {
  hostnames: string[]
  urlPrefixes: string[]
}

export type HostnameRule = {
  hostname: string
  includeSubdomains: boolean
}

export function parseExclusionLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

// WHATWG keeps an IPv6 host bracketed (`[::1]`) and accepts `_` in labels, which
// internal networks use (`my_host.lan`). Both are hosts the browser reports in
// tab URLs, so a rule for them must be storable and matchable. Dot-separated
// labels cannot be empty: URL parsing accepts `.example.com`, but a page's
// hostname never starts with a dot, so storing such a rule would exclude
// nothing while the settings page reported it as saved.
const HOSTNAME_PATTERN =
  /^(?:[a-z0-9_][a-z0-9_-]*(?:\.[a-z0-9_][a-z0-9_-]*)*|\[[0-9a-f:.]+\])$/

// Normalize the forms a user may paste into the hostname box: a bare host, a
// host with a port, or a full URL. A leading `*.` widens the rule to
// subdomains. Anything that does not reduce to a bare host returns null so the
// settings page can warn, instead of silently keeping the site tracked.
export function parseHostnameRule(rule: string): HostnameRule | null {
  const trimmed = rule.trim()
  if (trimmed === '') return null
  const includeSubdomains = trimmed.startsWith('*.')
  const candidate = includeSubdomains ? trimmed.slice(2) : trimmed
  let parsed: URL
  try {
    parsed = new URL(
      candidate.includes('://') ? candidate : `https://${candidate}`,
    )
  } catch {
    return null
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.pathname !== '/' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null
  }
  const hostname = stripTrailingDot(parsed.hostname.toLowerCase())
  if (!HOSTNAME_PATTERN.test(hostname)) return null

  return { hostname, includeSubdomains }
}

// WHATWG URL parsing keeps a trailing root dot (`private.example.`), which the
// browser resolves to the same site as `private.example`. Drop a single dot so
// a fully-qualified host still matches its exclusion rule.
function stripTrailingDot(hostname: string): string {
  return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
}

// Browsers report tab URLs with ASCII (punycode) hosts and percent-encoded
// paths. A prefix typed with a Unicode host must match that form too.
function canonicalPrefix(prefix: string): string {
  try {
    return new URL(prefix).href
  } catch {
    return prefix
  }
}

// `https://private.example` and `http://localhost:3000` name a whole site. As
// bare text they would also match `https://private.example.org/` and
// `http://localhost:30001/`, so end them with the `/` that browsers report.
const ORIGIN_ONLY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]+$/i

function matchesUrlPrefix(url: string, rule: string): boolean {
  if (rule === '') return false
  const prefix = ORIGIN_ONLY.test(rule) ? `${rule}/` : rule
  return url.startsWith(prefix) || url.startsWith(canonicalPrefix(prefix))
}

// Schemes that browsers report in tab URLs.
const URL_PREFIX_SCHEMES = new Set([
  'http:',
  'https:',
  'file:',
  'about:',
  'chrome:',
  'edge:',
  'chrome-extension:',
  'moz-extension:',
  'safari-web-extension:',
])

// A URL-prefix rule must be an absolute URL with one of those schemes. A
// scheme-less line such as `example.com/private/` (or `localhost:3000/`, whose
// "scheme" parses as `localhost:`) can never match the browser's absolute tab
// URL, so it returns null and the settings page warns instead of silently
// keeping the site tracked.
export function parseUrlPrefix(prefix: string): string | null {
  const trimmed = prefix.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (!URL_PREFIX_SCHEMES.has(parsed.protocol)) return null
  // Only `about:` URLs have no `//`; `chrome:newtab` would never match.
  const rest = trimmed.slice(parsed.protocol.length)
  if (parsed.protocol !== 'about:' && !rest.startsWith('//')) return null
  return trimmed
}

// Browsers report some tabs as a non-special scheme that *wraps* another URL:
// Firefox Reader View (`about:reader?url=…`), `view-source:https://…` and
// `blob:https://…`. `new URL()` gives those an empty hostname, so a hostname
// rule for the wrapped site would never match and the tab's URL and title
// would be recorded despite the exclusion. Return the underlying URL too.
function unwrapUrl(url: string): string | null {
  if (url.startsWith('view-source:')) {
    const inner = url.slice('view-source:'.length)
    return inner === '' ? null : inner
  }
  if (url.startsWith('blob:')) {
    const inner = url.slice('blob:'.length)
    return inner === '' ? null : inner
  }
  if (url.startsWith('about:reader')) {
    const query = url.indexOf('?')
    if (query === -1) return null
    for (const pair of url.slice(query + 1).split('&')) {
      const eq = pair.indexOf('=')
      if (eq === -1) continue
      if (pair.slice(0, eq) !== 'url') continue
      try {
        return decodeURIComponent(pair.slice(eq + 1)) || null
      } catch {
        return null
      }
    }
    return null
  }
  return null
}

function candidateUrls(url: string): string[] {
  const inner = unwrapUrl(url)
  return inner === null ? [url] : [url, inner]
}

export function isCaptureExcluded(
  url: string,
  rules: CaptureExclusions,
): boolean {
  return candidateUrls(url).some((candidate) => {
    if (rules.urlPrefixes.some((rule) => matchesUrlPrefix(candidate, rule))) {
      return true
    }
    try {
      const hostname = stripTrailingDot(
        new URL(candidate).hostname.toLowerCase(),
      )
      return rules.hostnames.some((rule) => {
        const parsedRule = parseHostnameRule(rule)
        if (!parsedRule) return false
        return parsedRule.includeSubdomains
          ? hostname === parsedRule.hostname ||
              hostname.endsWith(`.${parsedRule.hostname}`)
          : hostname === parsedRule.hostname
      })
    } catch {
      return false
    }
  })
}
