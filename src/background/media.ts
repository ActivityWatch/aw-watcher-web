import browser from 'webextension-polyfill'
import type { AWClient, IEvent } from 'aw-client'
import config from '../config'
import { getActiveWindowTab, getBrowser, sanitizeUrl } from './helpers'
import {
  getCaptureExclusions,
  getHostname,
  getProfileName,
  getStripUrlPath,
} from '../storage'
import { isCaptureExcluded } from '../capture-exclusions'
import { decodeURL } from './url'
import { originalTitle } from './urlInTitle'

interface AudibleTab {
  tabId: number
  url: string
  title: string
}

/** Independent queue: never read/write the foreground previous-data cache. */
export function createMediaCapture(client: AWClient) {
  let queue: Promise<void> = Promise.resolve()
  let generation = 0
  let recordedBucket: string | undefined

  function enqueue(task: () => Promise<void>) {
    const result = queue.then(task)
    queue = result.catch(() => {
      // Do not log tab metadata, or let an unavailable server stop later samples.
      console.warn('Unable to record background media snapshot')
    })
    return queue
  }

  async function enabled() {
    const settings = await browser.storage.local.get([
      'enabled',
      'trackBackgroundMedia',
    ])
    return settings.enabled === true && settings.trackBackgroundMedia === true
  }

  // Resolve the settings read BEFORE comparing generations: an opt-out that
  // lands while the read is in flight bumps `generation`, but the read may still
  // return the stale enabled value. Evaluating the comparison first would let
  // that stale `true` through.
  async function isCurrent(expectedGeneration: number) {
    const on = await enabled()
    return on && expectedGeneration === generation
  }

  async function send(
    bucketId: string,
    tabs: AudibleTab[],
    now: Date,
    expectedGeneration = generation,
  ) {
    // Like foreground heartbeats, only named profiles add the field. Read it
    // before the control re-check so no await separates that check from send.
    const data: Record<string, unknown> = { tabs }
    const profile = await getProfileName()
    if (profile) data.profile = profile
    // Never publish tab metadata after a control change. A sample can await an
    // earlier heartbeat (e.g. closing a stale bucket) before reaching here, so
    // re-check right before transmission. Empty snapshots are always allowed:
    // they close an open bucket and carry no metadata.
    if (tabs.length && !(await isCurrent(expectedGeneration))) return
    // aw-client's public EventData type allows scalars only, but both server
    // APIs accept JSON objects/arrays. Keep the schema typed here and limit
    // the compatibility cast to this transport boundary.
    const event: IEvent = {
      timestamp: now,
      duration: 0,
      data: data as unknown as IEvent['data'],
    }
    try {
      await client.heartbeat(
        bucketId,
        config.heartbeat.intervalInSeconds + 20,
        event,
      )
    } catch {
      if (tabs.length && !(await isCurrent(expectedGeneration))) return
      // Bounded recreation/retry, always using the media type. Do not call
      // the foreground helper: it retries bucket creation forever.
      await client.ensureBucket(
        bucketId,
        'web.tab.audible',
        (await getHostname()) ?? 'unknown',
      )
      if (tabs.length && !(await isCurrent(expectedGeneration))) return
      await client.heartbeat(
        bucketId,
        config.heartbeat.intervalInSeconds + 20,
        event,
      )
    }
    recordedBucket = tabs.length ? bucketId : undefined
  }

  async function clear(now: Date) {
    const bucketId = recordedBucket
    // Attempt the control event once even on failure; never block opt-out
    // indefinitely. Without it, duration ends at the last successful sample.
    recordedBucket = undefined
    if (bucketId) await send(bucketId, [], now)
  }

  function sample(nowOverride?: Date) {
    const expectedGeneration = generation
    return enqueue(async () => {
      if (expectedGeneration !== generation) return
      if (!(await enabled())) {
        await clear(nowOverride ?? new Date())
        return
      }
      // Read the foreground tab on both sides of the audible query. If the user
      // switches to an audible tab while we are reading, filtering against a
      // single foreground id would exclude the old foreground and include the
      // new one — recording the current foreground as background media. Skip
      // that inconsistent sample instead; the next alarm observes a stable state.
      const foregroundBefore = await getActiveWindowTab()
      const audible = await browser.tabs.query({ audible: true })
      const foreground = await getActiveWindowTab()
      if (foregroundBefore?.id !== foreground?.id) return
      // Timestamp the observation, not the queue time: a sample delayed behind
      // an earlier heartbeat must not be backdated to when it was enqueued.
      const observedAt = nowOverride ?? new Date()
      // Same rule as foreground heartbeats: with 'Strip URL path' on, store only
      // scheme://host:port/ so tokens and private paths never reach the bucket.
      const stripUrlPath = await getStripUrlPath()
      // A site excluded from foreground capture must not reappear here just
      // because it is playing audio in the background.
      const exclusions = await getCaptureExclusions()
      const candidates = audible.filter(
        (tab) =>
          tab.id !== undefined &&
          tab.id !== foreground?.id &&
          !tab.incognito &&
          // `audible` stays true for a tab the user muted; the README and
          // settings promise muted playback is not recorded.
          !tab.mutedInfo?.muted &&
          Boolean(tab.url && tab.title) &&
          !isCaptureExcluded(tab.url!, exclusions),
      )
      // With "Show URL in window title" on, the browser-reported title carries
      // the URL this extension added; record the page's own title, as
      // foreground heartbeats do, so the media bucket does not keep a path that
      // "Strip URL path" removed from the url field.
      const titled = await Promise.all(
        candidates.map(async (tab) => ({
          tab,
          title: await originalTitle(tab.id, tab.url!, tab.title!),
        })),
      )
      const tabs: AudibleTab[] = titled
        .filter(
          (entry): entry is { tab: typeof entry.tab; title: string } =>
            entry.title !== undefined,
        )
        .map(({ tab, title }) => ({
          tabId: tab.id!,
          url: decodeURL(stripUrlPath ? sanitizeUrl(tab.url!) : tab.url!),
          title,
        }))
        .sort((a, b) => a.tabId - b.tabId)
      const browserName = await getBrowser()
      const hostname = await getHostname()
      const bucketId = `aw-watcher-web-media-${browserName}${
        hostname === undefined ? '' : `_${hostname}`
      }`
      // A delayed query must not publish metadata after a control change.
      if (!(await isCurrent(expectedGeneration))) return
      // A new hostname/browser name moves samples to a new bucket. Close the
      // old one so its last audible set does not extend without a closing event.
      if (recordedBucket && recordedBucket !== bucketId) {
        await send(recordedBucket, [], observedAt)
      }
      await send(bucketId, tabs, observedAt, expectedGeneration)
    })
  }

  function settingsChanged(now = new Date()) {
    // Invalidate synchronously, before waiting for the serialized transaction.
    generation++
    return enqueue(async () => {
      if (!(await enabled())) await clear(now)
    })
  }

  return { sample, settingsChanged }
}
