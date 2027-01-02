import browser from 'webextension-polyfill'
import {
  getActiveWindowTab,
  getTab,
  getTabCount,
  getTabGroup,
  getTabReferrer,
  sanitizeUrl,
} from './helpers'
import config from '../config'
import { AWClient, IEvent } from 'aw-client'
import { getBucketId, sendHeartbeat } from './client'
import {
  getCaptureExclusions,
  getStripUrlPath,
  getEnabled,
  getHeartbeatAt,
  getHeartbeatData,
  getProfileName,
  getReferrerEnabled,
  setHeartbeatData,
} from '../storage'
import deepEqual from 'deep-equal'
import { CaptureExclusions, isCaptureExcluded } from '../capture-exclusions'
import * as punycode from 'punycode.js'
import { originalTitle } from './urlInTitle'
import { titleSuffix, titleToken } from '../urlInTitle'

// How far apart two heartbeats of the same page may be and still make one event;
// the time between two that are further apart is not recorded. Chromium 120 to
// 152 can hold the alarm back for up to 30 seconds, after an alarm of any other
// installed extension, so allow for that and 10 seconds to spare (#185).
const MERGE_WINDOW_IN_SECONDS = config.heartbeat.intervalInSeconds + 40

const VIEW_SOURCE = 'view-source:'

function decodeURL(url: string): string {
  try {
    const parsed = new URL(url)
    if (!parsed.hostname.includes('xn--')) {
      return url
    }

    // Do not assign parsed.hostname — the setter converts Unicode back to
    // punycode. Rebuild from parsed parts so userinfo is never mistaken
    // for the hostname.
    const decodedHost = punycode.toUnicode(parsed.hostname)
    const userinfo =
      parsed.username === ''
        ? ''
        : `${parsed.username}${
            parsed.password === '' ? '' : `:${parsed.password}`
          }@`
    const port = parsed.port === '' ? '' : `:${parsed.port}`
    return `${parsed.protocol}//${userinfo}${decodedHost}${port}${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch (e) {
    console.error('Error decoding URL:', e)
    return url
  }
}

// The host as titles show it. Without the port in the punycode call, which
// takes it for a part of the last label.
function displayHost(parsed: URL): string {
  const host = punycode.toUnicode(parsed.hostname)
  return parsed.port ? `${host}:${parsed.port}` : host
}

// As the browser titles the front page of the same site.
const siteTitle = (parsed: URL) =>
  displayHost(parsed).replace(/^www\./, '') || parsed.protocol

// Browsers title a page that is still loading, or has no title, with its own
// URL: without scheme, credentials and `www.`, and with some escapes decoded.
// With "Strip URL path" on, that title would give the path away. Page titles
// that only mention a URL are left alone.
function stripUrlTitle(title: string, url: string, maxLength = 4096): string {
  // Chromium titles a page's source `view-source:site.test/path`, Firefox with
  // the page's whole URL, credentials included.
  if (url.startsWith(VIEW_SOURCE)) {
    const prefix = title.startsWith(VIEW_SOURCE) ? VIEW_SOURCE : ''
    const page = url.slice(VIEW_SOURCE.length)
    return (
      prefix +
      stripUrlTitle(title.slice(prefix.length), page, 4096 - prefix.length)
    )
  }
  let parsed: URL
  let host: string
  try {
    parsed = new URL(url)
    host = displayHost(parsed)
  } catch {
    return title
  }
  // Compared as bytes: browsers differ in which escapes they decode, and a URL
  // may hold bytes that are no valid UTF-8.
  const plain = (text: string) => {
    const bytes = text
      .replace(/[\u0080-\u{10ffff}]/gu, (char) =>
        String.fromCharCode(...new TextEncoder().encode(char)),
      )
      .replace(/%([0-9a-f]{2})/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
    const rest = bytes.toLowerCase().startsWith(parsed.protocol)
      ? bytes.slice(parsed.protocol.length).replace(/^\/\//, '')
      : bytes
    return rest.replace(/^www\./i, '').replace(/\/$/, '')
  }
  const withCredentials = parsed.href
  parsed.username = ''
  parsed.password = ''
  const { href } = parsed
  // Nothing to give away. A remembered event comes by here again with its URL
  // already stripped, and has to stay as the server holds it.
  if (plain(withCredentials) === plain(parsed.host)) return title
  const forms = [href, href.replace(parsed.host, () => host), withCredentials]
  // Chromium titles a local file with its name only.
  if (parsed.protocol === 'file:') forms.push(href.split('/').at(-1) ?? '')
  const shown = plain(title)
  const isUrl = forms.some((form) =>
    // Chromium cuts a longer title to 4096 characters, in the middle.
    title.length < maxLength
      ? plain(form) === shown
      : plain(form).startsWith(shown.slice(0, 1000)),
  )
  return isUrl ? siteTitle(parsed) : title
}

// When a page changes its address itself (history.pushState), the browser
// reports the new URL while the tab still has the old page's title. Remember
// for each tab at which URL its current title appeared, so that the title of an
// excluded page is not recorded for the page that follows it (#345).
type TabTitle = {
  reported: string
  title: string
  since: number
  // More than one if the page moved right after the title appeared.
  titleUrls: string[]
  url: string
}
const tabTitles = new Map<number, TabTitle>()

// The browser can stop the background script while a page is being read, and
// start it again for the move itself. Session storage outlives that. It is kept
// in memory only, so nothing about an excluded page reaches the disk. Undefined
// in browsers without it.
let titleStore: browser.Storage.StorageArea | undefined
const TITLE_KEY = 'tabTitle:'

// Has to finish before the first tab event is handled.
export async function restoreTabTitles(
  store: browser.Storage.StorageArea | undefined,
) {
  titleStore = store
  try {
    for (const [key, value] of Object.entries((await store?.get()) ?? {})) {
      if (key.startsWith(TITLE_KEY))
        tabTitles.set(Number(key.slice(TITLE_KEY.length)), value as TabTitle)
    }
  } catch (err) {
    console.error('Could not restore tab titles:', err)
  }
}

function rememberTitle(id: number, entry: TabTitle) {
  tabTitles.set(id, entry)
  titleStore
    ?.set({ [TITLE_KEY + id]: entry })
    .catch((err) => console.error('Could not store a tab title:', err))
}

// Some pages set the next page's title just before they change the address. A
// title this new may belong to either page.
const TITLE_BEFORE_MOVE_MS = 1000

// Chromium cuts longer titles, also in the middle of the URL we add.
const MAX_TITLE_LENGTH = 4096

// What "Show URL in window title" can have added to a title at these URLs. A
// title rewritten after a move is still the old page's title.
function urlSuffixes(urls: string[]): string[] {
  return urls.flatMap((url) => {
    try {
      const parsed = new URL(url)
      return [false, true].map((domainOnly) =>
        titleSuffix(titleToken(parsed, domainOnly)),
      )
    } catch {
      return []
    }
  })
}

// A title without unread counters and unsaved marks at its ends. Apps add those
// to whatever title is there: "(1) Inbox", "* Notes", "Report •".
const withoutMarks = (title: string) =>
  title
    .replace(/^(?:[([{]\d+\+?[)\]}]|[^\p{L}\p{N}([{])+/u, '')
    .replace(/(?:[([{]\d+\+?[)\]}]|[^\p{L}\p{N})\]}])+$/u, '')

// Returns the URLs that the tab's current title may belong to. Has to see every
// title change, also in background tabs and on excluded pages. A tab that was
// looked up can be older than the last update, so it never replaces one.
function trackTitle(tab: browser.Tabs.Tab, isUpdate: boolean): string[] {
  const { id, url } = tab
  if (id === undefined || !url) return []
  const now = Date.now()
  const reported = tab.title ?? ''
  const last = tabTitles.get(id)
  const suffixes = urlSuffixes(last ? [url, last.url] : [url])
  const added = suffixes.find((suffix) => reported.endsWith(suffix)) ?? ''
  let title = reported.slice(0, reported.length - added.length)
  let since = now
  let titleUrls = [url]
  // Several updates can report the old title, with the old URL in it, before
  // the text we add follows the move.
  if (
    last &&
    (last.reported === reported ||
      last.title === title ||
      (withoutMarks(title) !== '' &&
        withoutMarks(last.title) === withoutMarks(title)) ||
      suffixes.some(
        (suffix) =>
          (last.title + suffix).slice(0, MAX_TITLE_LENGTH) === reported,
      ))
  ) {
    ;({ title, since, titleUrls } = last)
    if (url !== last.url && now - since < TITLE_BEFORE_MOVE_MS)
      titleUrls = [...titleUrls, url]
  }
  if (isUpdate || !last)
    rememberTitle(id, { reported, title, since, titleUrls, url })
  return titleUrls
}

export const tabRemovedListener = (tabId: number) => {
  tabTitles.delete(tabId)
  titleStore
    ?.remove(TITLE_KEY + tabId)
    .catch((err) => console.error('Could not forget a tab title:', err))
}

// Stored URLs use Unicode hosts for display. Also re-check the browser's
// ASCII-host representation so newly added punycode prefixes stop replay.
function isExcludedUrl(url: string, exclusions: CaptureExclusions): boolean {
  if (isCaptureExcluded(url, exclusions)) return true
  try {
    return isCaptureExcluded(new URL(url).href, exclusions)
  } catch {
    // Malformed historical URLs have no canonical representation.
    return false
  }
}

function isExcludedEvent(
  data: IEvent['data'] | null | undefined,
  exclusions: CaptureExclusions,
): boolean {
  return (
    !!data &&
    typeof data.url === 'string' &&
    isExcludedUrl(data.url, exclusions)
  )
}

// What both replay paths (the closing heartbeat before an excluded page and the
// ordinary previous-data send) do with a remembered event: drop a referrer a rule
// now covers, matched on the raw URL before "Strip URL path" can shorten it past
// a URL-prefix rule, then shorten url, title and referrer if stripping is on. Mutates.
function prepareRememberedEvent(
  data: IEvent['data'],
  exclusions: CaptureExclusions,
  stripUrlPath: boolean,
) {
  if (
    typeof data.referrer === 'string' &&
    isExcludedUrl(data.referrer, exclusions)
  ) {
    delete data.referrer
  }
  if (!stripUrlPath) return
  data.title = stripUrlTitle(data.title as string, data.url as string)
  data.url = decodeURL(sanitizeUrl(data.url as string))
  if (data.referrer) {
    data.referrer = decodeURL(sanitizeUrl(data.referrer as string))
  }
}

function formatHeartbeatLogData(data: IEvent['data']) {
  return Object.entries(data)
    .map(([key, value]) => {
      const formattedValue =
        typeof value === 'string'
          ? JSON.stringify(value)
          : value === undefined
            ? 'undefined'
            : JSON.stringify(value)
      return `${key}=${formattedValue}`
    })
    .join(', ')
}

// When this browser was last known to have focus.
let focusSeenAt: Date | undefined

// Whether a window of this browser has keyboard focus. Undefined where nothing
// can tell: Firefox for Android has no windows API, and the call fails while no
// window is open.
async function getBrowserFocused(): Promise<boolean | undefined> {
  try {
    const focused = (await browser.windows?.getLastFocused())?.focused
    if (focused) focusSeenAt = new Date()
    return focused
  } catch (e) {
    console.debug('Could not ask for the focused window', e)
    return undefined
  }
}

// Chromium adds groupId to Tab objects, but webextension-polyfill's types omit it.
type TabWithGroup = browser.Tabs.Tab & { groupId?: number }

// Chromium tab group id; -1 or undefined when the tab is not in a group.
type HeartbeatTab = Pick<
  browser.Tabs.Tab,
  'id' | 'url' | 'title' | 'audible' | 'incognito'
> & {
  groupId?: number
  // Where the title appeared: another URL if the page kept it while moving.
  titleUrls: string[]
}

// Returns whether the tab's data was handed to sendHeartbeat.
async function heartbeat(
  client: AWClient,
  tab: HeartbeatTab | undefined,
  tabCount: number,
  focused: boolean | undefined,
  now: Date,
): Promise<boolean> {
  const enabled = await getEnabled()
  if (!enabled) {
    console.warn('Ignoring heartbeat because client has not been enabled')
    return false
  }

  if (!tab) {
    console.warn('Ignoring heartbeat because no active tab was found')
    return false
  }

  if (!tab.url) {
    console.warn('Ignoring heartbeat because tab is missing URL')
    return false
  }

  const exclusions = await getCaptureExclusions()
  const previousData = await getHeartbeatData(now)
  // A loss of focus is noticed late. Record it from when focus was last seen,
  // so that no focused time is added that may not have happened.
  let changedAt = now
  let closePrevious = true
  if (previousData?.focused && focused === false) {
    const previousAt = await getHeartbeatAt()
    // focusSeenAt is gone after a restart of the background script, and newer
    // than this sample if focus came back while it waited in the queue. Only
    // the last heartbeat is certain then.
    const seenAt =
      focusSeenAt && focusSeenAt < now ? focusSeenAt.getTime() : previousAt
    if (seenAt !== undefined && seenAt < now.getTime())
      changedAt = new Date(seenAt)
    // The previous event reaches previousAt already. A heartbeat before the
    // start of an event is not merged into it, but stored as a row of its own.
    closePrevious = previousAt === undefined || previousAt < changedAt.getTime()
  }
  if (isCaptureExcluded(tab.url, exclusions)) {
    // Close the previous event before the gap. Without this, the last
    // heartbeat for the permitted page stays at its previous timestamp and
    // nothing later merges into it, so the permitted time between that
    // heartbeat and the switch is lost — up to one heartbeat interval on
    // every switch into an excluded page. Sending previousData here leaks
    // nothing about the excluded tab.
    //
    // The pulsetime argument below is a *merge window*, not a duration: the
    // server merges the heartbeat into the previous event only when
    // `timestamp <= last.timestamp + last.duration + pulsetime`, and then sets
    // `last.duration = timestamp - last.timestamp` (see
    // `aw_transform.heartbeats.heartbeat_merge` in aw-core). Sending at
    // `changedAt - 1` therefore ends the permitted event before the switch; the
    // window never extends it into the excluded interval. Passing 0 here would
    // make the merge fail and insert a duplicate zero-duration event instead.
    // Persist the gap before network work: a failed close must not leave the
    // old page available to replay across later excluded samples. Even a
    // return to the same URL must start a fresh pulse.
    await setHeartbeatData(null)
    if (
      previousData &&
      closePrevious &&
      !isExcludedEvent(previousData, exclusions)
    ) {
      prepareRememberedEvent(previousData, exclusions, await getStripUrlPath())
      console.debug(
        `Sending closing heartbeat before exclusion: ${formatHeartbeatLogData(previousData)}`,
      )
      await sendHeartbeat(
        client,
        await getBucketId(),
        new Date(changedAt.getTime() - 1),
        previousData,
        MERGE_WINDOW_IN_SECONDS,
      )
    }
    return false
  }

  if (!tab.title) {
    console.warn('Ignoring heartbeat because tab is missing title')
    return false
  }

  // Extract only the fields we need so we don't retain references to the
  // full Tab object (which includes favIconUrl — a potentially large base64
  // data URI).  Over thousands of heartbeats the retained Tab references
  // cause unbounded memory growth (see #222).
  const { id, url, audible, incognito, groupId } = tab
  // With "Show URL in window title" on, the tab title carries the URL that
  // this extension added; record the page's own title.
  let title = await originalTitle(id, url, tab.title)
  if (title === undefined) {
    // The page changed while its title was read; its next update is sent.
    console.debug('Ignoring heartbeat because the tab changed while read')
    return false
  }
  if (tab.titleUrls.some((from) => isExcludedUrl(from, exclusions))) {
    // Record the visit, but under the site's name until the page has a title
    // of its own.
    title = siteTitle(new URL(url))
  }
  const stripUrlPath = await getStripUrlPath()
  const data: IEvent['data'] = {
    url: decodeURL(stripUrlPath ? sanitizeUrl(url) : url),
    title: stripUrlPath ? stripUrlTitle(title, url) : title,
    audible: audible ?? false,
    incognito,
    tabCount: tabCount,
  }
  if (focused !== undefined) data.focused = focused
  // Only set for users who named their profile, so the default case adds
  // nothing to event size.
  const profile = await getProfileName()
  if (profile) data.profile = profile
  // Opt-in, and only set when the page has a referrer. document.referrer is
  // fixed for the lifetime of a document, so it does not split events.
  if (id !== undefined && (await getReferrerEnabled())) {
    const referrer = await getTabReferrer(id, url)
    // The page the user came from is excluded too: matched on the raw URL,
    // before "strip URL path" can shorten it past a URL-prefix rule.
    if (referrer && !isExcludedUrl(referrer, exclusions)) {
      data.referrer = decodeURL(stripUrlPath ? sanitizeUrl(referrer) : referrer)
    }
  }
  // Likewise only set when the tab is in a Chromium tab group. Runs inside the
  // heartbeat queue, so the lookup cannot reorder sends.
  const group = await getTabGroup(groupId)
  if (group) {
    data.tab_group = group.title
    data.tab_group_color = group.color
  }
  // Match the exclusions before stripping: a URL-prefix rule needs the path.
  const previousExcluded = isExcludedEvent(previousData, exclusions)
  // What the server holds. If a setting changed it below, the next heartbeat
  // rightly starts a new event, and that is no sign of a second browser.
  const storedData = previousData && { ...previousData }
  if (previousData) {
    prepareRememberedEvent(previousData, exclusions, stripUrlPath)
  }
  if (
    previousData &&
    closePrevious &&
    !previousExcluded &&
    !deepEqual(previousData, data)
  ) {
    console.debug(
      `Sending heartbeat for previous data: ${formatHeartbeatLogData(previousData)}`,
    )
    await sendHeartbeat(
      client,
      await getBucketId(),
      new Date(changedAt.getTime() - 1),
      previousData,
      MERGE_WINDOW_IN_SECONDS,
      deepEqual(storedData, previousData),
    )
  }
  console.debug(`Sending heartbeat: ${formatHeartbeatLogData(data)}`)
  await sendHeartbeat(
    client,
    await getBucketId(),
    changedAt,
    data,
    previousData === null || previousExcluded ? 0 : MERGE_WINDOW_IN_SECONDS,
    deepEqual(storedData, data),
  )
  // A backdated event has to reach the present: the next heartbeat can be too
  // far from its start to merge.
  if (changedAt < now) {
    await sendHeartbeat(
      client,
      await getBucketId(),
      now,
      data,
      MERGE_WINDOW_IN_SECONDS,
      true,
    )
  }
  await setHeartbeatData(data, now)
  return true
}

// Chrome can report URL and title changes before a preceding asynchronous
// heartbeat finishes. Serialize the complete previousData read/send/write
// transaction so each update observes the preceding update.
let heartbeatQueue: Promise<void> = Promise.resolve()

function snapshotTab(tab: TabWithGroup, isUpdate = false): HeartbeatTab {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    audible: tab.audible,
    incognito: tab.incognito,
    groupId: tab.groupId,
    titleUrls: trackTitle(tab, isUpdate),
  }
}

// Start the tab, tab-count and focus lookups when the event fires, not when its queued
// task runs. While the server is slow or down, sendHeartbeat's retries hold the
// queue, so a task can run long after its event; reading the tab then would
// attach the tab active at that later moment to the event's timestamp (#284).
// The tab is snapshotted so a long backlog does not retain full Tab objects.
function lookupTabAtEventTime(tab: Promise<TabWithGroup | undefined>) {
  const lookup = Promise.all([
    tab.then((t) => (t ? snapshotTab(t) : undefined)),
    // After the tab's own lookup, so that tabs closing together with it are
    // counted out: a number from halfway would make an event of its own.
    tab.then(getTabCount),
    getBrowserFocused(),
  ])
  // Awaited inside the queued task; avoid an unhandled rejection until then.
  lookup.catch(() => undefined)
  return lookup
}

// Call this before starting asynchronous work so queue order matches event
// order.
function queueHeartbeat(task: () => Promise<void>) {
  // Preserve the consent state when this event arrives, even if the queue is
  // blocked until after tracking resumes. heartbeat() also checks before send.
  const enabledAtEventTime = getEnabled()
  enabledAtEventTime.catch(() => undefined)
  const queuedHeartbeat = heartbeatQueue.then(async () => {
    if (await enabledAtEventTime) await task()
  })

  // Keep processing later heartbeats if one fails, while still returning the
  // original rejection to the caller.
  heartbeatQueue = queuedHeartbeat.catch(() => undefined)
  return queuedHeartbeat
}

export const sendInitialHeartbeat = (client: AWClient) =>
  sendActiveTabHeartbeat(client, 'startup')

// For events that name no tab.
async function sendActiveTabHeartbeat(client: AWClient, reason: string) {
  const now = new Date()
  const lookup = lookupTabAtEventTime(getActiveWindowTab())
  await queueHeartbeat(async () => {
    const [activeWindowTab, tabCount, focused] = await lookup
    if (!activeWindowTab) return
    console.debug(`Sending heartbeat for ${reason}`)
    await heartbeat(client, activeWindowTab, tabCount, focused, now)
  })
}

export const heartbeatAlarmListener =
  (client: AWClient) => async (alarm: browser.Alarms.Alarm) => {
    if (alarm.name !== config.heartbeat.alarmName) return
    await sendActiveTabHeartbeat(client, 'alarm')
  }

let checkingFocus = false

// Sends a heartbeat only if the focus is not what the last one recorded, so that
// asking often doesn't split events on a ticking title (#304).
export const checkFocus = async (client: AWClient) => {
  // While a slow server holds the queue, checks would pile up behind it and
  // then each send the same change.
  if (checkingFocus) return
  checkingFocus = true
  try {
    // A queued heartbeat may be about to record the change.
    await heartbeatQueue
    const recorded = (await getHeartbeatData(new Date()))?.focused
    const focused = await getBrowserFocused()
    if (recorded === undefined || focused === undefined) return
    if (focused !== recorded)
      await sendActiveTabHeartbeat(client, 'focus check')
  } finally {
    checkingFocus = false
  }
}

export const tabActivatedListener =
  (client: AWClient) =>
  async (activeInfo: browser.Tabs.OnActivatedActiveInfoType) => {
    const now = new Date()
    // Activation sends a fresh heartbeat with the tab's current title, so the
    // next title-only change starts a new window instead of inheriting one
    // opened while the tab was in the background.
    startTitleContext(activeInfo.tabId, now)
    const lookup = lookupTabAtEventTime(getTab(activeInfo.tabId))
    await queueHeartbeat(async () => {
      const [tab, tabCount, focused] = await lookup
      console.debug('Sending heartbeat for tab activation')
      await heartbeat(client, tab, tabCount, focused, now)
    })
  }

// Chromium can report "no window" on the way from one of its windows to another,
// so let the focus settle before asking.
const FOCUS_SETTLE_MS = 200
let focusTimer: ReturnType<typeof setTimeout> | undefined

// What to record is asked for once the focus has settled, but a loss happened by
// the time the event arrived. The event does not always come (Brave, when the app
// is hidden), which checkFocus makes up for.
export const windowFocusChangedListener = (client: AWClient) => () => {
  focusSeenAt = new Date()
  clearTimeout(focusTimer)
  focusTimer = setTimeout(() => {
    sendActiveTabHeartbeat(client, 'focus change').catch((err) =>
      console.error('Could not record a focus change:', err),
    )
  }, FOCUS_SETTLE_MS)
}

// A live-updating <title> (price tickers, timers, unread counters) changes every
// second or two, and each change splits the event. Send at most one title-only
// update per tab and URL per heartbeat interval; the heartbeat alarm still
// records the current title (#304). URL and tab group changes are never throttled.
// Keyed by tab, so a background tab with its own live title cannot reset the
// active tab's window.
type TitleThrottleEntry = { url?: string; at: number }

const lastTitleOnlyUpdate = new Map<number, TitleThrottleEntry>()

// Many pages set their title in stages while they load ("YouTube", then the
// video's name). Titles in the first seconds after a navigation or activation
// are all sent, so that a visit shorter than the interval keeps its real title.
// A ticking title costs a few more events per page load, not per hour.
const TITLE_SETTLE_MS = 5000

type TitleContext = { start: number }
const titleContextStart = new Map<number, TitleContext>()

function getTitleContext(tabId: number): TitleContext {
  let context = titleContextStart.get(tabId)
  if (!context) {
    // A title without a navigation/activation is already settled, but still
    // needs an identity so a queued update cannot outlive a context reset.
    context = { start: -Infinity }
    titleContextStart.set(tabId, context)
  }
  return context
}

function startTitleContext(tabId: number, now: Date) {
  lastTitleOnlyUpdate.delete(tabId)
  // Drop expired entries so closed tabs do not accumulate.
  for (const [id, context] of titleContextStart) {
    if (now.getTime() - context.start >= TITLE_SETTLE_MS)
      titleContextStart.delete(id)
  }
  titleContextStart.set(tabId, { start: now.getTime() })
}

function isTitleSettling(tabId: number, now: Date): boolean {
  const start = titleContextStart.get(tabId)
  return start !== undefined && now.getTime() - start.start < TITLE_SETTLE_MS
}

function isTitleThrottled(
  tabId: number,
  url: string | undefined,
  now: Date,
): boolean {
  const last = lastTitleOnlyUpdate.get(tabId)
  return (
    last !== undefined &&
    last.url === url &&
    now.getTime() - last.at < config.heartbeat.intervalInSeconds * 1000
  )
}

function openTitleWindow(
  tabId: number,
  url: string | undefined,
  now: Date,
  context: TitleContext,
) {
  // A reset or cleanup invalidates pending writes, even when two activations
  // share a timestamp or the newer context has already expired.
  if (titleContextStart.get(tabId) !== context) return
  // Drop expired entries so closed tabs do not accumulate.
  const windowMs = config.heartbeat.intervalInSeconds * 1000
  for (const [id, entry] of lastTitleOnlyUpdate) {
    if (now.getTime() - entry.at >= windowMs) lastTitleOnlyUpdate.delete(id)
  }
  lastTitleOnlyUpdate.set(tabId, { url, at: now.getTime() })
}

export const tabUpdatedListener =
  (client: AWClient) =>
  async (
    tabId: number,
    changeInfo: browser.Tabs.OnUpdatedChangeInfoType & { groupId?: number },
    tab: browser.Tabs.Tab,
  ) => {
    const tabSnapshot = snapshotTab(tab, true)
    if (
      changeInfo.url === undefined &&
      changeInfo.title === undefined &&
      changeInfo.audible === undefined &&
      changeInfo.groupId === undefined
    ) {
      return
    }
    if (tab.active === false) return

    const now = new Date()
    // Sound that starts or stops is sent at once, also while a title ticks.
    const titleOnly =
      changeInfo.url === undefined &&
      changeInfo.groupId === undefined &&
      changeInfo.audible === undefined
    const throttled = () => isTitleThrottled(tabId, tabSnapshot.url, now)
    const limited = titleOnly && !isTitleSettling(tabId, now)
    if (limited && throttled()) return
    // Navigation (including away and back to the same URL) and group changes
    // start a new context whose first title update must not inherit the old window.
    if (changeInfo.url !== undefined || changeInfo.groupId !== undefined) {
      startTitleContext(tabId, now)
    }

    const titleContext = getTitleContext(tabId)

    // Resolve foreground eligibility, tab count and focus at event time, even if
    // a send holds the queue.
    const activeTabId = getActiveWindowTab().then((activeTab) => activeTab?.id)
    const tabCount = activeTabId.then(getTabCount)
    const focused = getBrowserFocused()
    // A paused event can be dropped without ever awaiting these lookups.
    activeTabId.catch(() => undefined)
    tabCount.catch(() => undefined)
    await queueHeartbeat(async () => {
      if ((await activeTabId) !== tabId) return
      // An update queued before this one may have been sent in the meantime.
      if (limited && throttled()) return

      console.debug('Sending heartbeat for tab update')
      const sent = await heartbeat(
        client,
        tabSnapshot,
        await tabCount,
        await focused,
        now,
      )
      // Only a title that was sent holds back the next ones. An update without
      // a title, or while paused, must not suppress the real title (#306).
      if (titleOnly && sent)
        openTitleWindow(tabId, tabSnapshot.url, now, titleContext)
    })
  }
