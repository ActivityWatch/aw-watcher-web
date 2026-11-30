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

const HOSTNAME_PATTERN = /^[a-z0-9.-]+$/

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
  if (!hostname.includes('.') && hostname !== 'localhost') return null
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

// A URL-prefix rule must be an absolute http(s) URL. A scheme-less line such as
// `example.com/private/` can never match the browser's absolute tab URL, so it
// returns null and the settings page warns instead of silently keeping the site
// tracked.
export function parseUrlPrefix(prefix: string): string | null {
  const trimmed = prefix.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  return trimmed
}

export function isCaptureExcluded(
  url: string,
  rules: CaptureExclusions,
): boolean {
  if (
    rules.urlPrefixes.some(
      (prefix) =>
        prefix !== '' &&
        (url.startsWith(prefix) || url.startsWith(canonicalPrefix(prefix))),
    )
  ) {
    return true
  }
  try {
    const hostname = stripTrailingDot(new URL(url).hostname.toLowerCase())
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
}
