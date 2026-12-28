import browser from 'webextension-polyfill'
import { isCaptureExcluded } from '../capture-exclusions'
import {
  titlePreface,
  titleSuffix,
  titleToken,
  URL_CHANGED_MESSAGE,
  WRITTEN_TITLE_ATTR,
} from '../urlInTitle'
import {
  getCaptureExclusions,
  watchCaptureExclusions,
  getUrlInTitle,
  getUrlInTitleApplied,
  getUrlInTitleDomainOnly,
  setUrlInTitleApplied,
  watchUrlInTitle,
  watchUrlInTitleDomainOnly,
  getFirefoxTitlePrefaces,
  setFirefoxTitlePrefaces,
} from '../storage'

type Settings = { enabled: boolean; domainOnly: boolean }

const CONTENT_SCRIPT_ID = 'url-in-title'
const CONTENT_SCRIPT_FILE = 'src/content/urlInTitle.js'
const WEB_PAGE_PATTERNS = ['http://*/*', 'https://*/*']

const isWebPage = (url: string | undefined) =>
  url !== undefined && /^https?:\/\//.test(url)

/**
 * Chromium has no API for the window title, so we inject a content script
 * that rewrites document.title (which Chromium uses as the window title).
 * The script reads the domain-only setting itself and follows its changes.
 */
async function syncChromium(chrome: any, { enabled }: Settings) {
  const registered: unknown[] =
    await chrome.scripting.getRegisteredContentScripts({
      ids: [CONTENT_SCRIPT_ID],
    })

  if (enabled) {
    if (registered.length === 0) {
      await chrome.scripting.registerContentScripts([
        {
          id: CONTENT_SCRIPT_ID,
          matches: WEB_PAGE_PATTERNS,
          js: [CONTENT_SCRIPT_FILE],
          runAt: 'document_end',
        },
      ])
    }
    await setUrlInTitleApplied(true)
    // Registered scripts only run on future page loads.
    await forEachWebTab((tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        files: [CONTENT_SCRIPT_FILE],
      }),
    )
    return
  }

  if (registered.length > 0) {
    await chrome.scripting.unregisterContentScripts({
      ids: [CONTENT_SCRIPT_ID],
    })
  }
  if (!(await getUrlInTitleApplied())) return
  await forEachWebTab((tabId) =>
    chrome.scripting.executeScript({
      target: { tabId },
      func: removeUrlFromTitle,
      args: [WRITTEN_TITLE_ATTR],
    }),
  )
  await setUrlInTitleApplied(false)
}

/**
 * Serialized and run in the page, so it must be self-contained. If the content
 * script from this extension instance is running, stop it. Otherwise (e.g. it
 * was orphaned by a reload) undo its last write ourselves; the orphaned
 * observer notices it has lost its runtime and stays out of the way.
 */
function removeUrlFromTitle(writtenTitleAttr: string) {
  const controller = (globalThis as any).__awUrlInTitle
  if (controller) {
    controller.stop()
    return
  }
  const root = document.documentElement
  const raw = root.getAttribute(writtenTitleAttr)
  root.removeAttribute(writtenTitleAttr)
  let written
  try {
    written = JSON.parse(raw ?? '')
  } catch {
    return
  }
  const { title, suffix } = written ?? {}
  if (typeof title !== 'string' || typeof suffix !== 'string') return
  if (!title.endsWith(suffix) || !document.title.includes(title)) return
  const own = title.slice(0, -suffix.length)
  document.title = document.title.replace(title, () => own)
}

async function forEachWebTab(fn: (tabId: number) => Promise<unknown>) {
  const tabs = await browser.tabs.query({ url: WEB_PAGE_PATTERNS })
  await Promise.all(
    tabs.map((tab) =>
      // Some pages (e.g. the Chrome Web Store) refuse script injection.
      tab.id === undefined ? undefined : fn(tab.id).catch(() => undefined),
    ),
  )
}

/**
 * Firefox can prepend to the window title directly, without touching the
 * page. The preface is per window, so update it whenever a window's active
 * tab or its URL changes.
 */
let firefoxSettings: Settings = { enabled: false, domainOnly: false }
let firefoxQueue = Promise.resolve()

// Serialized, and reads the window's active tab when it runs rather than
// trusting the event's tab, so rapid tab switches can't finish out of order
// and leave a stale URL.
function updateFirefoxPreface(windowId: number) {
  firefoxQueue = firefoxQueue
    .then(async () => {
      const [tab] = await browser.tabs.query({ windowId, active: true })
      const show =
        firefoxSettings.enabled &&
        tab !== undefined &&
        !tab.incognito &&
        isWebPage(tab.url) &&
        // Window watchers would otherwise record the address of a page that
        // this extension must not record.
        !isCaptureExcluded(tab.url!, await getCaptureExclusions())
      const owned = await getFirefoxTitlePrefaces()
      if (show) {
        const preface = titlePreface(
          titleToken(new URL(tab.url!), firefoxSettings.domainOnly),
        )
        await browser.windows.update(windowId, { titlePreface: preface })
        owned[windowId] = preface
      } else {
        const preface = owned[windowId]
        if (!preface) return
        const window = await browser.windows.get(windowId)
        // Another extension may have replaced our prefix in the meantime.
        if (window.title?.startsWith(preface)) {
          await browser.windows.update(windowId, { titlePreface: '' })
        }
        delete owned[windowId]
      }
      await setFirefoxTitlePrefaces(owned)
    })
    .catch((err) => console.error('Failed to update title preface:', err))
  return firefoxQueue
}

async function syncFirefox(settings: Settings) {
  firefoxSettings = settings
  const windows = await browser.windows.getAll({
    windowTypes: ['normal', 'popup'],
  })
  await Promise.all(
    windows.map((w) => w.id !== undefined && updateFirefoxPreface(w.id)),
  )
}

function listenFirefox() {
  browser.windows.onRemoved.addListener((windowId) => {
    firefoxQueue = firefoxQueue
      .then(async () => {
        const owned = await getFirefoxTitlePrefaces()
        delete owned[windowId]
        await setFirefoxTitlePrefaces(owned)
      })
      .catch((err) => console.error('Failed to forget title preface:', err))
  })
  browser.tabs.onActivated.addListener(({ windowId }) => {
    if (firefoxSettings.enabled) updateFirefoxPreface(windowId)
  })
  browser.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (!firefoxSettings.enabled || changeInfo.url === undefined || !tab.active)
      return
    if (tab.windowId !== undefined) updateFirefoxPreface(tab.windowId)
  })
}

const usesContentScript = () =>
  import.meta.env.VITE_TARGET_BROWSER !== 'firefox' &&
  Boolean((globalThis as any).chrome?.scripting?.registerContentScripts)

/**
 * Whether page titles may carry the URL suffix added by the content script.
 * Stays true after the option is turned off until open tabs have been cleaned
 * up.
 */
export const pageTitlesHaveUrl = async () =>
  usesContentScript() &&
  ((await getUrlInTitle()) || (await getUrlInTitleApplied()))

// Serialized into the tab: only remove text covered by this document's exact
// last-write marker. A global setting or a matching suffix is not provenance.
function readOriginalTitle(
  url: string,
  title: string,
  writtenTitleAttr: string,
) {
  let expectedUrl = url
  try {
    const parsed = new URL(url)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      expectedUrl = parsed.href
    }
  } catch {
    // Keep url as-is if it cannot be parsed.
  }
  if (location.href !== expectedUrl) return null
  let written
  try {
    written = JSON.parse(
      document.documentElement.getAttribute(writtenTitleAttr) ?? '',
    )
  } catch {
    written = undefined
  }
  // Chromium truncates the title it reports for a tab at kMaxTitleChars while
  // document.title keeps the full string. In full-URL mode a long URL (Kibana
  // or Grafana state URLs, SAML redirects) pushes the written marker past that
  // cut, so both `includes(wrote)` and the equality fallback below fail and the
  // page goes silently unrecorded. A reported title at exactly the cut that
  // prefixes the document title is that truncation, not another document, so
  // compare against the full title.
  // 4096 is Chromium's kMaxTitleChars. It is inlined because this function is
  // serialized into the page, so it cannot close over module constants.
  const reported =
    title.length === 4096 &&
    document.title.length > title.length &&
    document.title.startsWith(title)
      ? document.title
      : title
  const { title: wrote, suffix } = written ?? {}
  if (
    typeof wrote === 'string' &&
    typeof suffix === 'string' &&
    wrote.endsWith(suffix)
  ) {
    const own = wrote.slice(0, -suffix.length)
    // Text right after our URL means a longer address: a title the page saved
    // at another address and put back, not the one we wrote last.
    const at = reported.indexOf(wrote)
    if (at !== -1 && !/^\S/.test(reported.slice(at + wrote.length)))
      return reported.replace(wrote, () => own)
    // The page set this title and the content script has added the suffix since.
    // Don't wait for the update that reports the suffix: it only changes the
    // title, so the heartbeat throttle can drop it.
    if (document.title === wrote && reported === own) return own
    if (document.title === '') {
      // The page cleared its title after this one was captured. Chromium may
      // have cut our last write at 4096 characters; the marker still has the
      // full title, so recover that before scanning for a suffix. A 4200-char
      // page title has no ` - ` in the truncated capture, and recording the
      // cut would split that page across two titles.
      if (title.length === 4096 && wrote.startsWith(title)) return own
      // Take our suffix off, or as much of it as Chromium's cut left. This
      // never drops the sample: the URL Chromium shows while the title stays
      // empty can end like our suffix too, and then every later sample would
      // be lost. That URL loses its ending instead.
      let at = title.indexOf(' - ')
      while (at !== -1) {
        const end = title.slice(at)
        if (end === suffix || (title.length === 4096 && suffix.startsWith(end)))
          return title.slice(0, at)
        at = title.indexOf(' - ', at + 1)
      }
    }
  }
  // An untitled page (plain text, raw JSON) keeps an empty document.title
  // while Chromium reports the URL as the tab title. That fallback is the
  // browser's, not a suffix we wrote, so keep it as the original instead of
  // discarding the sample as stale.
  if (document.title === '' && title !== '') return title
  // Navigation/title changes can race even an immediate capture, e.g. a
  // pushState in full-URL mode rewrites the suffix. Drop a stale sample whose
  // provenance is gone rather than guess from its suffix.
  if (document.title !== reported) return undefined
  return reported
}

// A renderer blocked by a modal dialog or a long main-thread task never runs
// the injected function, so the injection promise does not settle. Captures
// run one at a time in the heartbeat queue, so an unbounded wait would stall
// every later heartbeat; bound it and keep the browser's title instead.
const INJECTION_TIMEOUT_MS = 1000

/**
 * Removes a suffix this feature wrote from a title read without the DOM marker
 * (the injection timed out, so we cannot ask the document). The content script
 * appends exactly ` - <token>`, where the token is the full URL or the domain;
 * both are derivable from the tab URL. Returns the title unchanged when it
 * carries neither suffix.
 *
 * Provenance is unavailable on this path, so a page-authored title that ends
 * with exactly ` - <its own URL>` (or ` - <its own host>/`) is stripped as
 * well. That is the deliberate trade-off: the alternative is recording the
 * decorated title, which splits one page's activity across two titles on every
 * timed-out capture. `injectImmediately` keeps this path rare, and the marker
 * path (`readOriginalTitle`) preserves such text exactly.
 */
function stripRecognisedSuffix(title: string, url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  parsed.username = ''
  parsed.password = ''
  for (const token of [titleToken(parsed, false), titleToken(parsed, true)]) {
    const suffix = titleSuffix(token)
    if (title.endsWith(suffix)) return title.slice(0, -suffix.length)
  }
  // Chromium truncates tab titles at kMaxTitleChars (4096). A long full-URL
  // suffix can be cut off before its end, so strip a trailing prefix of a
  // recognised suffix (` - <token>`) when the title hits that limit.
  if (title.length === 4096) {
    for (const token of [titleToken(parsed, false), titleToken(parsed, true)]) {
      const suffix = titleSuffix(token)
      const sep = titleSuffix('')
      let idx = title.lastIndexOf(sep)
      while (idx !== -1) {
        const tail = title.slice(idx)
        if (tail.length > sep.length && suffix.startsWith(tail)) {
          return title.slice(0, idx)
        }
        if (idx === 0) break
        idx = title.lastIndexOf(sep, idx - 1)
      }
    }
  }
  return undefined
}

function stripWrittenSuffix(title: string, url: string): string {
  return stripRecognisedSuffix(title, url) ?? title
}

function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function originalTitle(
  tabId: number | undefined,
  url: string,
  title: string,
): Promise<string | undefined> {
  if (tabId === undefined || !(await pageTitlesHaveUrl())) return title
  try {
    const results = await bounded<{ result?: unknown }[]>(
      (globalThis as any).chrome.scripting.executeScript({
        target: { tabId },
        func: readOriginalTitle,
        args: [url, title, WRITTEN_TITLE_ATTR],
        // Run now instead of waiting for document_idle. A page still loading
        // would otherwise push the read past the timeout, forcing the
        // provenance-less `stripWrittenSuffix` path on ordinary captures.
        injectImmediately: true,
      }),
      INJECTION_TIMEOUT_MS,
    )
    // Timed out: the renderer is busy, so we cannot read the DOM marker. Do
    // not record the browser-reported title as-is: with the feature on it is
    // `<page title> - <token>`, and recording it would leak the URL (and break
    // domain-only mode) while splitting the event against stripped samples.
    // Strip a suffix we can recognise locally instead of dropping the sample.
    if (results === undefined) return stripWrittenSuffix(title, url)
    // Navigated away before the read ran: only recover the title when we
    // recognise and strip our own suffix for `url`. Reject unmatched
    // samples (`undefined`) rather than returning them unchanged, which
    // could leak a stale URL suffix from an earlier SPA snapshot.
    if (results[0]?.result === null) return stripRecognisedSuffix(title, url)
    return typeof results[0]?.result === 'string'
      ? results[0].result
      : undefined
  } catch {
    // Closed tabs, restricted pages, and pages without injection permission:
    // strip a suffix we can recognise locally instead of recording it as-is.
    return stripWrittenSuffix(title, url)
  }
}

export function setupUrlInTitle() {
  let sync: (settings: Settings) => Promise<void>
  const chrome = (globalThis as any).chrome
  if (import.meta.env.VITE_TARGET_BROWSER === 'firefox') {
    listenFirefox()
    sync = syncFirefox
    watchCaptureExclusions(() => enqueue({}))
  } else if (usesContentScript()) {
    sync = (settings) => syncChromium(chrome, settings)
    // Pages can change their URL without any DOM event the content script
    // sees (pushState/replaceState without the Navigation API), but the
    // browser still reports it here.
    browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (!settings.enabled || changeInfo.url === undefined) return
      browser.tabs
        .sendMessage(tabId, { type: URL_CHANGED_MESSAGE })
        .catch(() => undefined)
    })
  } else {
    return
  }

  // Serialize so toggling quickly can't interleave register/unregister.
  let queue = Promise.resolve()
  let settings: Settings = { enabled: false, domainOnly: false }
  const enqueue = (update: Partial<Settings>) => {
    queue = queue
      .then(() => {
        settings = { ...settings, ...update }
        return sync(settings)
      })
      .catch((err) => console.error('Failed to sync URL in title:', err))
  }

  Promise.all([getUrlInTitle(), getUrlInTitleDomainOnly()]).then(
    ([enabled, domainOnly]) => enqueue({ enabled, domainOnly }),
  )
  watchUrlInTitle((enabled) => enqueue({ enabled: Boolean(enabled) }))
  watchUrlInTitleDomainOnly((domainOnly) =>
    enqueue({ domainOnly: Boolean(domainOnly) }),
  )
}
