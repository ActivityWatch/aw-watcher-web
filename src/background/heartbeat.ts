import browser from 'webextension-polyfill'
import { getActiveWindowTab, getTab, getTabGroup, getTabs } from './helpers'
import config from '../config'
import { AWClient, IEvent } from 'aw-client'
import { getBucketId, sendHeartbeat } from './client'
import {
  getEnabled,
  getHeartbeatData,
  getProfileName,
  setHeartbeatData,
} from '../storage'
import deepEqual from 'deep-equal'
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

  if (!tab.url || !tab.title) {
    console.warn('Ignoring heartbeat because tab is missing URL or title')
    return
  }

  // Extract only the fields we need so we don't retain references to the
  // full Tab object (which includes favIconUrl — a potentially large base64
  // data URI).  Over thousands of heartbeats the retained Tab references
  // cause unbounded memory growth (see #222).
  const { url, title, audible, incognito, groupId } = tab
  const data: IEvent['data'] = {
    url: decodeURL(url),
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
  if (previousData && !deepEqual(previousData, data)) {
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
    config.heartbeat.intervalInSeconds + 20,
  )
  await setHeartbeatData(data)
}

// Bucket type of the video-call tabs (Meet, Teams, Zoom) that are open, in
// front or not, with or without sound. The active-tab bucket only sees the tab
// in front, so a call is lost while the user presents another window or reads
// another tab, and the one speaking hears nothing. Only the address says it is
// a call, so a tab left open after the call counts until it is closed.
export const CALL_BUCKET_TYPE = 'web.tab.call'

// A host is this domain or one of its subdomains, never a look-alike such as
// notzoom.us: the hostname equals it, or ends with a dot and it.
const isHost = (hostname: string, domain: string): boolean =>
  hostname === domain || hostname.endsWith('.' + domain)

// Google Meet room (abc-defg-hij), not the home or landing pages.
const MEET_ROOM = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/

const isMeetUrl = (
  protocol: string,
  hostname: string,
  pathname: string,
): boolean =>
  protocol === 'https:' &&
  hostname === 'meet.google.com' &&
  MEET_ROOM.test(pathname)

// Zoom web client: the /wc/ pages of zoom.us or one of its subdomains
// (us02web.zoom.us, …), parsed so that notzoom.us or a zoom.us in the query
// string is not taken for a call.
const isZoomUrl = (
  protocol: string,
  hostname: string,
  pathname: string,
): boolean =>
  protocol === 'https:' &&
  isHost(hostname, 'zoom.us') &&
  pathname.startsWith('/wc/')

// Microsoft Teams: only the meeting pages, not the chat or calendar views of
// the same web app. A meeting is told by its join link (/l/meetup-join/,
// /meet/), the join flag of the web app (?meetingjoin=true) or its pre-join
// screen. A call started from a chat has none of these, so it is not seen.
const TEAMS_HOST =
  /^(?:teams\.microsoft\.com|teams\.cloud\.microsoft|teams\.live\.com)$/
const TEAMS_MEETING =
  /(?:^|[/?#&])(?:l\/meetup-join\/|meet\/|meetingjoin=true|pre-join-calling)/

const isTeamsMeetingUrl = (
  protocol: string,
  hostname: string,
  pathname: string,
  search: string,
  hash: string,
): boolean =>
  protocol === 'https:' &&
  TEAMS_HOST.test(hostname) &&
  TEAMS_MEETING.test(pathname.slice(1) + search + hash)

export const isCallUrl = (url?: string): boolean => {
  if (!url) return false
  try {
    const { protocol, hostname, pathname, search, hash } = new URL(url)
    return (
      isMeetUrl(protocol, hostname, pathname) ||
      isZoomUrl(protocol, hostname, pathname) ||
      isTeamsMeetingUrl(protocol, hostname, pathname, search, hash)
    )
  } catch {
    return false
  }
}

// A failure here must never cost the active-tab heartbeat that follows it.
async function sendCallHeartbeats(client: AWClient, now: Date) {
  try {
    await sendCallHeartbeatsUnsafe(client, now)
  } catch (e) {
    console.error('Failed to send call heartbeats', e)
  }
}

async function sendCallHeartbeatsUnsafe(client: AWClient, now: Date) {
  if (!(await getEnabled())) return

  const tabs = (await getTabs()).filter((tab) => isCallUrl(tab.url))
  if (tabs.length === 0) return

  const bucketId = `${await getBucketId()}-call`
  for (const tab of tabs) {
    if (!tab.url || !tab.title) continue
    const data: IEvent['data'] = {
      url: decodeURL(tab.url),
      title: tab.title,
      incognito: tab.incognito,
    }
    console.debug(`Sending call heartbeat: ${formatHeartbeatLogData(data)}`)
    await sendHeartbeat(
      client,
      bucketId,
      now,
      data,
      config.heartbeat.intervalInSeconds + 20,
      CALL_BUCKET_TYPE,
    )
  }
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
    console.debug('Sending initial heartbeat', activeWindowTab?.url)
    await heartbeat(client, activeWindowTab, tabs.length, now)
  })
}

export const heartbeatAlarmListener =
  (client: AWClient) => async (alarm: browser.Alarms.Alarm) => {
    if (alarm.name !== config.heartbeat.alarmName) return

    const now = new Date()
    const lookup = lookupTabAtEventTime(getActiveWindowTab())
    await queueHeartbeat(async () => {
      await sendCallHeartbeats(client, now)
      const [activeWindowTab, tabCount] = await lookup
      if (!activeWindowTab) return
      console.debug('Sending heartbeat for alarm', activeWindowTab.url)
      await heartbeat(client, activeWindowTab, tabCount, now)
    })
  }

export const tabActivatedListener =
  (client: AWClient) =>
  async (activeInfo: browser.Tabs.OnActivatedActiveInfoType) => {
    const now = new Date()
    const lookup = lookupTabAtEventTime(getTab(activeInfo.tabId))
    await queueHeartbeat(async () => {
      // Leaving a call tab: record it before it goes to the back.
      await sendCallHeartbeats(client, now)
      const [tab, tabCount] = await lookup
      console.debug('Sending heartbeat for tab activation', tab?.url)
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
      changeInfo.groupId === undefined
    ) {
      return
    }

    const now = new Date()
    const tabSnapshot = snapshotTab(tab)
    await queueHeartbeat(async () => {
      const activeWindowTab = await getActiveWindowTab()
      if (activeWindowTab?.id !== tabId) return

      const tabs = await getTabs()
      console.debug('Sending heartbeat for tab update', tabSnapshot.url)
      await heartbeat(client, tabSnapshot, tabs.length, now)
    })
  }
