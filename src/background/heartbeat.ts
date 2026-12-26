import browser from 'webextension-polyfill'
import {
  getActiveWindowTab,
  getTab,
  getTabGroup,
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
  getProfileName,
  setHeartbeatData,
} from '../storage'
import deepEqual from 'deep-equal'
import { CaptureExclusions, isCaptureExcluded } from '../capture-exclusions'
import * as punycode from 'punycode.js'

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

// Stored URLs use Unicode hosts for display. Also re-check the browser's
// ASCII-host representation so newly added punycode prefixes stop replay.
function isExcludedEvent(
  data: IEvent['data'] | null | undefined,
  exclusions: CaptureExclusions,
): boolean {
  if (!data || typeof data.url !== 'string') return false
  if (isCaptureExcluded(data.url, exclusions)) return true
  try {
    return isCaptureExcluded(new URL(data.url).href, exclusions)
  } catch {
    // Malformed historical URLs have no canonical representation.
    return false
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

// Chromium adds groupId to Tab objects, but webextension-polyfill's types omit it.
type TabWithGroup = browser.Tabs.Tab & { groupId?: number }

// Chromium tab group id; -1 or undefined when the tab is not in a group.
type HeartbeatTab = Pick<
  browser.Tabs.Tab,
  'url' | 'title' | 'audible' | 'incognito'
> & { groupId?: number }

async function heartbeat(
  client: AWClient,
  tab: HeartbeatTab | undefined,
  tabCount: number,
  now: Date,
) {
  const enabled = await getEnabled()
  if (!enabled) {
    console.warn('Ignoring heartbeat because client has not been enabled')
    return
  }

  if (!tab) {
    console.warn('Ignoring heartbeat because no active tab was found')
    return
  }

  if (!tab.url) {
    console.warn('Ignoring heartbeat because tab is missing URL')
    return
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
    const previousData = await getHeartbeatData()
    // Persist the gap before network work: a failed close must not leave the
    // old page available to replay across later excluded samples. Even a
    // return to the same URL must start a fresh pulse.
    await setHeartbeatData(null)
    if (previousData && !isExcludedEvent(previousData, exclusions)) {
      if (await getStripUrlPath()) {
        previousData.url = decodeURL(sanitizeUrl(previousData.url as string))
      }
      console.debug(
        `Sending closing heartbeat before exclusion: ${formatHeartbeatLogData(previousData)}`,
      )
      await sendHeartbeat(
        client,
        await getBucketId(),
        new Date(now.getTime() - 1),
        previousData,
        config.heartbeat.intervalInSeconds + 20,
      )
    }
    return
  }

  if (!tab.title) {
    console.warn('Ignoring heartbeat because tab is missing title')
    return
  }

  // Extract only the fields we need so we don't retain references to the
  // full Tab object (which includes favIconUrl — a potentially large base64
  // data URI).  Over thousands of heartbeats the retained Tab references
  // cause unbounded memory growth (see #222).
  const { url, title, audible, incognito, groupId } = tab
  const stripUrlPath = await getStripUrlPath()
  const data: IEvent['data'] = {
    url: decodeURL(stripUrlPath ? sanitizeUrl(url) : url),
    title,
    audible: audible ?? false,
    incognito,
    tabCount: tabCount,
  }
  // Only set for users who named their profile, so the default case adds
  // nothing to event size.
  const profile = await getProfileName()
  if (profile) data.profile = profile
  // Likewise only set when the tab is in a Chromium tab group. Runs inside the
  // heartbeat queue, so the lookup cannot reorder sends.
  const group = await getTabGroup(groupId)
  if (group) {
    data.tab_group = group.title
    data.tab_group_color = group.color
  }
  const previousData = await getHeartbeatData()
  // Match the exclusions before stripping: a URL-prefix rule needs the path.
  const previousExcluded = isExcludedEvent(previousData, exclusions)
  if (previousData && stripUrlPath) {
    previousData.url = decodeURL(sanitizeUrl(previousData.url as string))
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
      config.heartbeat.intervalInSeconds + 20,
    )
  }
  console.debug(`Sending heartbeat: ${formatHeartbeatLogData(data)}`)
  await sendHeartbeat(
    client,
    await getBucketId(),
    now,
    data,
    previousData === null || previousExcluded
      ? 0
      : config.heartbeat.intervalInSeconds + 20,
  )
  await setHeartbeatData(data)
}

// Chrome can report URL and title changes before a preceding asynchronous
// heartbeat finishes. Serialize the complete previousData read/send/write
// transaction so each update observes the preceding update.
let heartbeatQueue: Promise<void> = Promise.resolve()

function snapshotTab(tab: TabWithGroup): HeartbeatTab {
  return {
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
    const lookup = lookupTabAtEventTime(getTab(activeInfo.tabId))
    await queueHeartbeat(async () => {
      const [tab, tabCount] = await lookup
      console.debug('Sending heartbeat for tab activation')
      await heartbeat(client, tab, tabCount, now)
    })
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
    const tabSnapshot = snapshotTab(tab)
    // Resolve foreground eligibility at event time, even if a send holds the queue.
    const activeTabId = getActiveWindowTab().then((activeTab) => activeTab?.id)
    // A paused event can be dropped without ever awaiting this lookup.
    activeTabId.catch(() => undefined)
    await queueHeartbeat(async () => {
      if ((await activeTabId) !== tabId) return

      const tabs = await getTabs()
      console.debug('Sending heartbeat for tab update')
      await heartbeat(client, tabSnapshot, tabs.length, now)
    })
  }
