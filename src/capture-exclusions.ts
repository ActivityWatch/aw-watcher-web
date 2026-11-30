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
  const hostname = parsed.hostname.toLowerCase()
  if (!HOSTNAME_PATTERN.test(hostname)) return null
  if (!hostname.includes('.') && hostname !== 'localhost') return null
  return { hostname, includeSubdomains }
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
    const hostname = new URL(url).hostname.toLowerCase()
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
