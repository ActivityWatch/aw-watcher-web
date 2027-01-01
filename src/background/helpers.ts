import browser from 'webextension-polyfill'
import { FetchError } from 'aw-client'
import {
  getBrowserName,
  getBrowserNameUserSelected,
  setBrowserName,
} from '../storage'
import { forkBucketFromBrowserInfo } from './browserFork'

async function refineFirefoxFork(): Promise<string> {
  // getBrowserInfo is Firefox-only; missing on Chromium and on Firefox < 51.
  const getBrowserInfo = (browser.runtime as any).getBrowserInfo
  if (typeof getBrowserInfo !== 'function') return 'firefox'
  try {
    const info = await getBrowserInfo.call(browser.runtime)
    return forkBucketFromBrowserInfo(info)
  } catch {
    return 'firefox'
  }
}

export const getTab = (id: number) => browser.tabs.get(id)
export const getTabs = (query: browser.Tabs.QueryQueryInfoType = {}) =>
  browser.tabs.query(query)

// tabs.query({}) returns every tab with everything about it. In Firefox that
// includes each favicon as a data: URL, so asking only for the number of tabs
// copied 4 MB per tab switch for somebody with 3,371 tabs (#193). Follow the tabs
// as they open and close instead, and ask again now and then in case an event
// was missed.
const RECOUNT_MS = 60 * 60 * 1000

let countOpenTabs = async () => (await getTabs()).length

export const getTabCount = () => countOpenTabs()

// Call this while the background script loads, so that no event is missed.
export function trackTabCount() {
  let open = new Set<number>()
  // Since the last query began: its answer may be older than these.
  const opened = new Set<number>()
  const closed = new Set<number>()
  let query: Promise<void> | undefined
  let queriedAt = 0

  const onOpened = (id: number) => {
    if (closed.has(id)) return
    opened.add(id)
    open.add(id)
  }
  const onClosed = (id: number) => {
    closed.add(id)
    open.delete(id)
  }
  browser.tabs.onCreated.addListener(({ id }) => {
    if (id !== undefined) onOpened(id)
  })
  browser.tabs.onRemoved.addListener((id) => onClosed(id))
  // Chromium can give a tab a new id when it shows a prerendered page.
  browser.tabs.onReplaced?.addListener((added, removed) => {
    onClosed(removed)
    onOpened(added)
  })

  const queryTabs = async () => {
    opened.clear()
    closed.clear()
    const tabs = await getTabs()
    const ids = tabs.flatMap(({ id }) => (id === undefined ? [] : [id]))
    open = new Set([...ids, ...opened].filter((id) => !closed.has(id)))
  }

  countOpenTabs = async () => {
    if (!query || Date.now() - queriedAt >= RECOUNT_MS) {
      queriedAt = Date.now()
      query = queryTabs()
    }
    const current = query
    try {
      await current
    } catch (error) {
      if (query === current) query = undefined
      throw error
    }
    return open.size
  }
}

export const getActiveWindowTab = async (): Promise<
  browser.Tabs.Tab | undefined
> => {
  const tabs = await getTabs({
    active: true,
    currentWindow: true,
  })

  if (tabs.length > 0) {
    return tabs[0]
  }

  console.debug('No active tab found in current window')

  const allTabs = await getTabs({
    active: true,
  })

  if (allTabs.length > 0) {
    return allTabs[0]
  }

  console.debug('No active tab found in any window')

  return undefined
}

// Tab group support from a contributor patch (c487e4d). webextension-polyfill's
// types omit the namespace, so reach for it via the global and treat its absence
// (Safari, Firefox before 139, or no "tabGroups" permission) as "no group".
export interface TabGroupInfo {
  title: string
  color: string
}

interface BrowserTabGroup {
  title?: string
  color: string
}

interface TabGroupsApi {
  get(groupId: number): Promise<BrowserTabGroup>
}

// Browsers report this groupId for tabs that are not in a group.
const TAB_GROUP_ID_NONE = -1

// Firefox has both globals, but its chrome.tabGroups.get() takes a callback and
// returns no promise, so "browser" goes first.
const getTabGroupsApi = (): Partial<TabGroupsApi> | undefined => {
  type Namespace = { tabGroups?: Partial<TabGroupsApi> }
  const { browser, chrome } = globalThis as {
    browser?: Namespace
    chrome?: Namespace
  }
  return browser?.tabGroups ?? chrome?.tabGroups
}

export const getTabGroup = async (
  groupId: number | undefined,
): Promise<TabGroupInfo | undefined> => {
  if (groupId === undefined || groupId === TAB_GROUP_ID_NONE) return undefined
  const tabGroups = getTabGroupsApi()
  if (!tabGroups?.get) return undefined
  try {
    const group = await tabGroups.get(groupId)
    return { title: group.title ?? '', color: group.color }
  } catch (e) {
    // The group may have been dissolved between the tab query and this call.
    console.debug('Could not resolve tab group', groupId, e)
    return undefined
  }
}

// Referrer support (#216). The tabs API does not expose a referrer, so read
// document.referrer from the page itself. This needs an optional permission
// that the settings page requests when the user enables the feature: the
// "scripting" API on Manifest V3 (host access is already granted there) and
// host access to all pages on Firefox's Manifest V2.
export const getReferrerPermissions = (): browser.Permissions.Permissions =>
  browser.runtime.getManifest().manifest_version >= 3
    ? { permissions: ['scripting'] }
    : { origins: ['<all_urls>'] }

// Keep a stalled page from holding up the serialized heartbeat queue.
const REFERRER_TIMEOUT_MS = 1000

interface PageReferrer {
  url: string
  referrer: string
}

const isPageReferrer = (value: unknown): value is PageReferrer =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as PageReferrer).url === 'string' &&
  typeof (value as PageReferrer).referrer === 'string'

async function readPageReferrer(tabId: number): Promise<unknown> {
  // Inject as early as possible: document.referrer is set when the document
  // is created, so there is no reason to wait for the page to finish loading.
  if (browser.scripting?.executeScript) {
    const [injection] = await browser.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => ({ url: location.href, referrer: document.referrer }),
    })
    return injection?.result
  }
  const [result] = await browser.tabs.executeScript(tabId, {
    code: '({ url: location.href, referrer: document.referrer })',
    runAt: 'document_start',
  })
  return result
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// Returns the referrer of the page currently shown in the tab, or undefined
// when there is none, the permission is missing, or the page cannot be
// scripted (browser-internal pages, extension stores, PDF viewers, ...).
export const getTabReferrer = async (
  tabId: number,
  url: string,
): Promise<string | undefined> => {
  try {
    if (!(await browser.permissions.contains(getReferrerPermissions()))) {
      return undefined
    }
    const page = await withTimeout(readPageReferrer(tabId), REFERRER_TIMEOUT_MS)
    // The script may have run in the previous document during a navigation;
    // only trust the result when it belongs to the URL being reported.
    if (!isPageReferrer(page) || page.url !== url) return undefined
    return page.referrer || undefined
  } catch (e) {
    console.debug('Could not read referrer for tab', tabId, e)
    return undefined
  }
}

export function emitNotification(title: string, message: string) {
  // Safari web extensions do not implement the notifications API. Throwing
  // here would abort the heartbeat being sent and leave the sync status stuck.
  if (!browser.notifications?.create) return
  browser.notifications.create({
    type: 'basic',
    iconUrl: browser.runtime.getURL('logo-128.png'),
    title,
    message,
  })
}

export const getBrowser = async (): Promise<string> => {
  const storedName = await getBrowserName()
  if (storedName) {
    // Edge (before 0.6.1) and Vivaldi were auto-detected as 'chrome', and that
    // name was persisted, so existing installs keep writing to the Chrome
    // bucket. Repair that stale automatic choice, but never override a name
    // the user picked explicitly in the settings page.
    if (storedName === 'chrome' && !(await getBrowserNameUserSelected())) {
      const detectedName = await detectBrowserName()
      if (detectedName === 'edge' || detectedName === 'vivaldi') {
        await setBrowserName(detectedName)
        return detectedName
      }
    }
    return storedName
  }

  let browserName = await detectBrowserName()
  // Refine Firefox-family detection so forks like Zen get their own bucket.
  if (browserName === 'firefox') {
    browserName = await refineFirefoxFork()
  }

  await setBrowserName(browserName)
  return browserName
}

// Vivaldi claims to be Chrome in its user agent and its client hints. But it
// adds a field of its own, vivExtData, to the windows that extensions see.
const isVivaldi = async (): Promise<boolean> => {
  try {
    const windows = await browser.windows.getAll()
    return windows.some((window) => 'vivExtData' in window)
  } catch (e) {
    console.debug('Could not look for Vivaldi windows', e)
    return false
  }
}

const detectBrowserName = async (): Promise<string> => {
  const browserName = detectBrowser()
  return browserName === 'chrome' && (await isVivaldi())
    ? 'vivaldi'
    : browserName
}

export const detectBrowser = () => {
  if ((navigator as any).brave?.isBrave()) {
    return 'brave'
  } else if (
    navigator.userAgent.includes('Opera') ||
    navigator.userAgent.includes('OPR')
  ) {
    return 'opera'
  } else if (navigator.userAgent.includes('Firefox')) {
    return 'firefox'
  } else if (
    // Edge UA includes 'Chrome', so check for Edge-specific tokens first.
    // Desktop Edge reports 'Edg/', Android Edge reports 'EdgA/'.
    navigator.userAgent.includes('Edg/') ||
    navigator.userAgent.includes('EdgA/')
  ) {
    return 'edge'
  } else if (navigator.userAgent.includes('Chrome')) {
    return 'chrome'
  } else if (navigator.userAgent.includes('Safari')) {
    return 'safari'
  } else {
    return 'unknown'
  }
}

export async function logHttpError<T extends Error>(error: T) {
  if (error instanceof FetchError) {
    return error.response
      .json()
      .then((data) =>
        console.error(
          `Status code: ${error.response.status}, response: ${data.message}`,
        ),
      )
      .catch(() => console.error(`Status code: ${error.response.status}`))
  } else {
    console.error('Unexpected error', error)
  }
}

export function sanitizeUrl(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  if (parsed.host === '') return parsed.protocol
  return `${parsed.protocol}//${parsed.host}/`
}
