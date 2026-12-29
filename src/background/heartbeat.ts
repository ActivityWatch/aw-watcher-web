import browser from 'webextension-polyfill'
import {
  getActiveTab,
  getActiveWindowTab,
  getTab,
  getTabGroup,
  getTabReferrer,
  getTabs,
  sanitizeUrl,
} from './helpers'
import config from '../config'
import { AWClient, IEvent } from 'aw-client'
import { getBucketId, sendHeartbeat } from './client'
import {
  getCaptureExclusions,
  getStripUrlPath,
  getEnabled,
  getHeartbeatData,
  getHeartbeatTime,
  getProfileName,
  getReferrerEnabled,
  getTrackOnlyWhenFocused,
  setHeartbeatData,
} from '../storage'
import deepEqual from 'deep-equal'
import { CaptureExclusions, isCaptureExcluded } from '../capture-exclusions'
import * as punycode from 'punycode.js'
import { originalTitle } from './urlInTitle'

// How far apart two heartbeats of the same page may be and still make one event;
// the time between two that are further apart is not recorded. Chromium 120 to
// 152 can hold the alarm back for up to 30 seconds, after an alarm of any other
// installed extension, so allow for that and 10 seconds to spare (#185).
const MERGE_WINDOW_IN_SECONDS = config.heartbeat.intervalInSeconds + 40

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

// Browsers title a page that is still loading, or has no title, with its own
// URL: without scheme, credentials and `www.`, and with some escapes decoded.
// With "Strip URL path" on, that title would give the path away. Page titles
// that only mention a URL are left alone.
function stripUrlTitle(title: string, url: string): string {
  let parsed: URL
  let host: string
  try {
    parsed = new URL(url)
    // Without the port, which punycode takes for a part of the last label.
    host = punycode.toUnicode(parsed.hostname)
  } catch {
    return title
  }
  if (parsed.port) host += `:${parsed.port}`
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
  parsed.username = ''
  parsed.password = ''
  const { href } = parsed
  // Nothing to give away. A remembered event comes by here again with its URL
  // already stripped, and has to stay as the server holds it.
  if (plain(href) === plain(parsed.host)) return title
  const forms = [href, href.replace(parsed.host, () => host)]
  // Chromium titles a local file with its name only.
  if (parsed.protocol === 'file:') forms.push(href.split('/').at(-1) ?? '')
  const shown = plain(title)
  const isUrl = forms.some((form) =>
    // Chromium cuts a longer URL to 4096 characters, in the middle.
    title.length < 4096
      ? plain(form) === shown
      : plain(form).startsWith(shown.slice(0, 1000)),
  )
  // As the browser titles the front page of the same site.
  return isUrl ? host.replace(/^www\./, '') || parsed.protocol : title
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

// Whether "Only track when browser is focused" leaves this moment out.
async function isIgnoredForFocus(): Promise<boolean> {
  // Firefox for Android has no windows API, and no focus to ask for.
  if (!browser.windows || !(await getTrackOnlyWhenFocused())) return false
  try {
    const window = await browser.windows.getLastFocused()
    return !window.focused
  } catch {
    // No browser windows (e.g. all closed on macOS)
    return true
  }
}

// Chromium adds groupId to Tab objects, but webextension-polyfill's types omit it.
type TabWithGroup = browser.Tabs.Tab & { groupId?: number }

// Chromium tab group id; -1 or undefined when the tab is not in a group.
type HeartbeatTab = Pick<
  browser.Tabs.Tab,
  'id' | 'url' | 'title' | 'audible' | 'incognito'
> & { groupId?: number }

// Extend the last sent event up to `end` and forget it, so that the next
// heartbeat starts a new event instead of filling the gap in between.
async function closePreviousEvent(
  client: AWClient,
  end: Date,
  exclusions: CaptureExclusions,
) {
  const previousData = await getPreviousData(end)
  // Persist the gap before network work: a failed close must not leave the
  // old page available to replay across later excluded samples. Even a
  // return to the same URL must start a fresh pulse.
  await setHeartbeatData(null)
  if (!previousData || isExcludedEvent(previousData, exclusions)) return
  prepareRememberedEvent(previousData, exclusions, await getStripUrlPath())
  console.debug(
    `Sending closing heartbeat: ${formatHeartbeatLogData(previousData)}`,
  )
  await sendHeartbeat(
    client,
    await getBucketId(),
    end,
    previousData,
    MERGE_WINDOW_IN_SECONDS,
  )
}

// Another profile of this browser can write to the same bucket. When the user
// changes to this one, the other one ends its event at that moment, and the
// server can only extend a bucket's latest event: let that heartbeat go first.
// On a busy computer it can take more than half a second. Waiting long costs
// nothing: the heartbeat still carries the time at which the focus came.
const FOCUS_GAIN_DELAY_MS = 3000
async function letOtherProfileFinish(now: Date) {
  // Without windows (Firefox for Android) the setting does nothing.
  if (!browser.windows || !(await getTrackOnlyWhenFocused())) return
  const delay = now.getTime() + FOCUS_GAIN_DELAY_MS - Date.now()
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
}

// The event to continue or to end. With the setting on, one that is too old for
// the server to extend is left over from an earlier session: the browser was
// quit without a focus change. Sending it again would record a visit that never
// was, and skip the wait for the other profile.
async function getPreviousData(now: Date) {
  const data = await getHeartbeatData()
  if (!data || !browser.windows || !(await getTrackOnlyWhenFocused()))
    return data
  const age = now.getTime() - ((await getHeartbeatTime()) ?? 0)
  return age > MERGE_WINDOW_IN_SECONDS * 1000 ? null : data
}

// Returns whether the tab's data was handed to sendHeartbeat.
async function heartbeat(
  client: AWClient,
  tab: HeartbeatTab | undefined,
  tabCount: number,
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
    // `now - 1` therefore ends the permitted event one millisecond before the
    // switch; the window never extends it into the excluded interval. Passing
    // 0 here would make the merge fail and insert a duplicate zero-duration
    // event instead.
    await closePreviousEvent(client, new Date(now.getTime() - 1), exclusions)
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
  const title = await originalTitle(id, url, tab.title)
  if (title === undefined) {
    // The page changed while its title was read; its next update is sent.
    console.debug('Ignoring heartbeat because the tab changed while read')
    return false
  }
  const stripUrlPath = await getStripUrlPath()
  const data: IEvent['data'] = {
    url: decodeURL(stripUrlPath ? sanitizeUrl(url) : url),
    title: stripUrlPath ? stripUrlTitle(title, url) : title,
    audible: audible ?? false,
    incognito,
    tabCount: tabCount,
  }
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
  const previousData = await getPreviousData(now)
  // Match the exclusions before stripping: a URL-prefix rule needs the path.
  const previousExcluded = isExcludedEvent(previousData, exclusions)
  // What the server holds. If a setting changed it below, the next heartbeat
  // rightly starts a new event, and that is no sign of a second browser.
  const storedData = previousData && { ...previousData }
  if (previousData) {
    prepareRememberedEvent(previousData, exclusions, stripUrlPath)
  }
  if (previousData && !previousExcluded && !deepEqual(previousData, data)) {
    console.debug(
      `Sending heartbeat for previous data: ${formatHeartbeatLogData(previousData)}`,
    )
    await sendHeartbeat(
      client,
      await getBucketId(),
      new Date(now.getTime() - 1),
      previousData,
      MERGE_WINDOW_IN_SECONDS,
      deepEqual(storedData, previousData),
    )
  }
  // The first heartbeat after a gap, whichever event it comes from.
  if (!previousData) await letOtherProfileFinish(now)
  console.debug(`Sending heartbeat: ${formatHeartbeatLogData(data)}`)
  await sendHeartbeat(
    client,
    await getBucketId(),
    now,
    data,
    previousData === null || previousExcluded ? 0 : MERGE_WINDOW_IN_SECONDS,
    deepEqual(storedData, data),
  )
  await setHeartbeatData(data, now)
  return true
}

// Chrome can report URL and title changes before a preceding asynchronous
// heartbeat finishes. Serialize the complete previousData read/send/write
// transaction so each update observes the preceding update.
let heartbeatQueue: Promise<void> = Promise.resolve()

function snapshotTab(tab: TabWithGroup): HeartbeatTab {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    audible: tab.audible,
    incognito: tab.incognito,
    groupId: tab.groupId,
  }
}

// Start the tab and tab-count lookups when the event fires, not when its queued
// task runs. While the server is slow or down, sendHeartbeat's retries hold the
// queue, so a task can run long after its event; reading the tab then would
// attach the tab active at that later moment to the event's timestamp (#284).
// The tab is snapshotted so a long backlog does not retain full Tab objects.
function lookupTabAtEventTime(tab: Promise<TabWithGroup | undefined>) {
  const lookup = Promise.all([
    tab.then((t) => (t ? snapshotTab(t) : undefined)),
    getTabs().then((tabs) => tabs.length),
  ])
  // Awaited inside the queued task; avoid an unhandled rejection until then.
  lookup.catch(() => undefined)
  return lookup
}

// Call this before starting asynchronous work so queue order matches event
// order.
function queueHeartbeat(
  task: () => Promise<void>,
  // Looked up now for the same reason: by the time the queue gets to this
  // event, the browser may have lost or regained focus.
  ignoredAtEventTime = isIgnoredForFocus(),
) {
  // Preserve the consent state when this event arrives, even if the queue is
  // blocked until after tracking resumes. heartbeat() also checks before send.
  const enabledAtEventTime = getEnabled()
  enabledAtEventTime.catch(() => undefined)
  ignoredAtEventTime.catch(() => undefined)
  const queuedHeartbeat = heartbeatQueue.then(async () => {
    if (!(await enabledAtEventTime)) return
    if (await ignoredAtEventTime) {
      console.debug('Ignoring heartbeat because browser is not focused')
      return
    }
    await task()
  })

  // Keep processing later heartbeats if one fails, while still returning the
  // original rejection to the caller.
  heartbeatQueue = queuedHeartbeat.catch(() => undefined)
  return queuedHeartbeat
}

export const sendInitialHeartbeat = async (client: AWClient) => {
  const now = new Date()
  await queueHeartbeat(async () => {
    const activeWindowTab = await getActiveWindowTab()
    const tabs = await getTabs()
    console.debug('Sending initial heartbeat')
    await heartbeat(client, activeWindowTab, tabs.length, now)
  })
}

export const heartbeatAlarmListener =
  (client: AWClient) => async (alarm: browser.Alarms.Alarm) => {
    if (alarm.name !== config.heartbeat.alarmName) return

    const now = new Date()
    const lookup = lookupTabAtEventTime(getActiveWindowTab())
    await queueHeartbeat(async () => {
      const [activeWindowTab, tabCount] = await lookup
      if (!activeWindowTab) return
      console.debug('Sending heartbeat for alarm')
      await heartbeat(client, activeWindowTab, tabCount, now)
    })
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
      const [tab, tabCount] = await lookup
      console.debug('Sending heartbeat for tab activation')
      await heartbeat(client, tab, tabCount, now)
    })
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
    const tabSnapshot = snapshotTab(tab)
    const throttled = () => isTitleThrottled(tabId, tabSnapshot.url, now)
    const limited = titleOnly && !isTitleSettling(tabId, now)
    if (limited && throttled()) return
    // Navigation (including away and back to the same URL) and group changes
    // start a new context whose first title update must not inherit the old window.
    if (changeInfo.url !== undefined || changeInfo.groupId !== undefined) {
      startTitleContext(tabId, now)
    }

    const titleContext = getTitleContext(tabId)

    // Resolve foreground eligibility at event time, even if a send holds the queue.
    const activeTabId = getActiveWindowTab().then((activeTab) => activeTab?.id)
    // A paused event can be dropped without ever awaiting this lookup.
    activeTabId.catch(() => undefined)
    await queueHeartbeat(async () => {
      if ((await activeTabId) !== tabId) return
      // An update queued before this one may have been sent in the meantime.
      if (limited && throttled()) return

      const tabs = await getTabs()
      console.debug('Sending heartbeat for tab update')
      const sent = await heartbeat(client, tabSnapshot, tabs.length, now)
      // Only a title that was sent holds back the next ones. An update without
      // a title, or while paused, must not suppress the real title (#306).
      if (titleOnly && sent)
        openTitleWindow(tabId, tabSnapshot.url, now, titleContext)
    })
  }

export const windowFocusChangedListener =
  (client: AWClient) => async (windowId: number) => {
    const now = new Date()
    const lost = windowId === browser.windows.WINDOW_ID_NONE
    const onlyWhenFocused = getTrackOnlyWhenFocused()
    const lookup = lost
      ? undefined
      : lookupTabAtEventTime(getActiveTab(windowId))
    await queueHeartbeat(
      async () => {
        if (!(await onlyWhenFocused)) return
        if (!lookup) {
          if (await getEnabled())
            await closePreviousEvent(client, now, await getCaptureExclusions())
          return
        }
        const [activeWindowTab, tabCount] = await lookup
        console.debug('Sending heartbeat for focus gain')
        await heartbeat(client, activeWindowTab, tabCount, now)
      },
      // The event itself says whether the browser has focus.
      Promise.resolve(false),
    )
  }
