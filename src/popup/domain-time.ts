import * as punycode from 'punycode.js'

// The window watcher's app names for each Chromium browser, from the web UI's
// browser_appnames and browser_appname_regex (aw-webui src/queries.ts), as one
// case-insensitive regex so an app matching both is not counted twice.
// Firefox is left out: its servers may refuse the popup's queries.
const appNames: Record<string, { exact: string[]; pattern: string }> = {
  chrome: {
    exact: [
      'com.google.Chrome',
      'com.google.ChromeDev',
      'org.chromium.Chromium',
      'company.thebrowser.dia',
    ],
    // Arc, Dia, Helium, Roar and Ungoogled Chromium run the Chrome build, so
    // their events land in the chrome bucket by default.
    pattern:
      '^(google[-_ ]?chrome|chrome|chromium|ungoogled[-_ ]?chromium|arc(\\.exe)?$|dia(\\.exe)?$|helium(\\.exe)?$|roar(\\.exe)?$)',
  },
  opera: { exact: ['com.opera.Opera'], pattern: '(opera)' },
  brave: { exact: ['com.brave.Browser'], pattern: '(brave)' },
  edge: {
    exact: ['com.microsoft.Edge', 'com.microsoft.EdgeDev'],
    pattern: '^(microsoft[-_ ]?edge|msedge)',
  },
  arc: { exact: [], pattern: '^arc(\\.exe)?$' },
  vivaldi: { exact: ['com.vivaldi.Vivaldi'], pattern: '(vivaldi)' },
  yandex: { exact: ['ru.yandex.Browser'], pattern: '(yandex)' },
  helium: { exact: ['net.imput.helium'], pattern: '(helium)' },
}

export function browserAppPattern(browser: string): string | undefined {
  const names = appNames[browser]
  if (!names) return undefined
  const exact = names.exact.map(
    (name) => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
  )
  return `(?i)(?:${[...exact, names.pattern].join('|')})`
}

// The bucket ids come from the browser, hostname and profile settings (a
// profile is escaped to letters, digits, space, '.', '_', '-' and '~').
// query2 splits on semicolons even inside quoted strings, so reject the rest.
const safeName = /^[\p{L}\p{M}\p{N} ._~-]+$/u

// Keep query construction separate from browser APIs so it can be tested directly.
// The time counted is what the web UI counts for the browser: events of this
// browser's bucket while its window was in front and the user was not away.
export function buildDomainTimeQuery(
  bucketId: string,
  url: string | undefined,
  context: { browser: string; hostname: string | undefined },
  now = new Date(),
) {
  let parsed: URL
  try {
    parsed = new URL(url ?? '')
  } catch {
    return undefined
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return undefined

  // query2 splits on semicolons even inside quoted strings. Bucket names here
  // come from the browser/hostname settings; reject unsafe query syntax.
  if (!safeName.test(bucketId)) return undefined
  // Window and AFK buckets are found by the hostname they record, as in the
  // web UI; without it the time can't be checked against them.
  if (context.hostname === undefined || !safeName.test(context.hostname))
    return undefined
  const appPattern = browserAppPattern(context.browser)
  if (appPattern === undefined) return undefined
  const hostname = parsed.hostname
  if (!/^[a-z0-9._:[\]-]+$/i.test(hostname)) return undefined
  // Heartbeats decode IDNs to Unicode. Match both stored and ASCII URL forms.
  const hosts = [...new Set([hostname, punycode.toUnicode(hostname)])]
  const escapedHost = hosts
    .map((host) =>
      host
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`),
    )
    .join('|')
  // Exact hostname, any port. Do not count subdomains, suffix lookalikes or
  // occurrences of the hostname in credentials, paths or query strings.
  const pattern = `^[hH][tT][tT][pP][sS]?://(?:[^/?#@]*@)?(?:${escapedHost})(?::[0-9]+)?(?:[/?#]|$)`
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return {
    hostname,
    timeperiods: [`${start.toISOString()}/${now.toISOString()}`],
    query: [
      `events = flood(query_bucket(${JSON.stringify(bucketId)}));`,
      // query2 preserves regex backslashes rather than JSON-unescaping them.
      `events = filter_keyvals_regex(events, "url", "${pattern}");`,
      `window = flood(query_bucket(find_bucket("aw-watcher-window_", ${JSON.stringify(context.hostname)})));`,
      `window = filter_keyvals_regex(window, "app", "${appPattern}");`,
      `afk = flood(query_bucket(find_bucket("aw-watcher-afk_", ${JSON.stringify(context.hostname)})));`,
      'not_afk = filter_keyvals(afk, "status", ["not-afk"]);',
      'window = filter_period_intersect(window, not_afk);',
      'events = filter_period_intersect(events, window);',
      'RETURN = sum_durations(events);',
    ],
  }
}

export function formatDuration(seconds: number): string {
  if (seconds > 0 && seconds < 60) return '<1m'
  const minutes = Math.floor(seconds / 60)
  return minutes < 60
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
