import { IEvent } from 'aw-client'
import browser from 'webextension-polyfill'
import type { CaptureExclusions } from './capture-exclusions'

function watchKey<T>(key: string, cb: (value: T) => void | Promise<void>) {
  const listener = (
    changes: browser.Storage.StorageAreaOnChangedChangesType,
  ) => {
    if (!(key in changes)) return
    cb(changes[key].newValue as T)
  }
  browser.storage.local.onChanged.addListener(listener)
  return () => browser.storage.local.onChanged.removeListener(listener)
}

// Subscribe before reading: a write whose change event arrives before the
// read's response would otherwise be missed, and the wait would never end.
function waitForKey<T>(key: string, desiredValue: T) {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      unsubscribe()
      resolve()
    }
    const unsubscribe = watchKey<T>(key, (value) => {
      if (value === desiredValue) done()
    })
    browser.storage.local.get(key).then(
      (_) => {
        if (_[key] === desiredValue) done()
      },
      (err) => {
        unsubscribe()
        reject(err)
      },
    )
  })
}

// `date` is when the last answer came, `heartbeat` the time that the last
// delivered heartbeat was stamped with. A slow server sets them apart.
type SyncStatus = { success?: boolean; date?: string; heartbeat?: string }
export const getSyncStatus = (): Promise<SyncStatus> =>
  browser.storage.local
    .get(['lastSyncSuccess', 'lastSuccessfulSync', 'lastHeartbeat'])
    .then(({ lastSyncSuccess, lastSuccessfulSync, lastHeartbeat }) => ({
      success:
        lastSyncSuccess === undefined
          ? lastSyncSuccess
          : Boolean(lastSyncSuccess),
      date:
        lastSuccessfulSync === undefined
          ? lastSuccessfulSync
          : String(lastSuccessfulSync),
      heartbeat:
        lastHeartbeat === undefined ? lastHeartbeat : String(lastHeartbeat),
    }))
// Use a new key: legacy `lastSync` includes failed attempts and cannot reliably
// tell us when data last reached the server. After upgrading, the date stays
// unknown until a successful send; subsequent failures leave that date alone.
export const setSyncStatus = (lastSyncSuccess: boolean, heartbeat?: Date) =>
  browser.storage.local.set(
    lastSyncSuccess
      ? {
          lastSyncSuccess,
          lastSuccessfulSync: new Date().toISOString(),
          ...(heartbeat && { lastHeartbeat: heartbeat.toISOString() }),
        }
      : { lastSyncSuccess },
  )
export const watchSyncSuccess = (
  cb: (success: boolean | undefined) => void | Promise<void>,
) => watchKey('lastSyncSuccess', cb)
export const watchSyncDate = (
  cb: (date: string | undefined) => void | Promise<void>,
) => watchKey('lastSuccessfulSync', cb)

// HTTP status of the last failed send (0: server unreachable), shown in the
// popup next to "Connected: ✖".
export const getSyncErrorStatus = (): Promise<number | undefined> =>
  browser.storage.local
    .get('lastSyncErrorStatus')
    .then(({ lastSyncErrorStatus }) =>
      typeof lastSyncErrorStatus === 'number' ? lastSyncErrorStatus : undefined,
    )
export const watchSyncErrorStatus = (
  cb: (status: number | undefined) => void | Promise<void>,
) => watchKey('lastSyncErrorStatus', cb)
export const setSyncErrorStatus = (lastSyncErrorStatus: number) =>
  browser.storage.local.set({ lastSyncErrorStatus })

type ConsentStatus = { consent?: boolean; required?: boolean }
export const getConsentStatus = async (): Promise<ConsentStatus> =>
  browser.storage.local
    .get(['consentRequired', 'consent'])
    .then(({ consent, consentRequired }) => ({
      consent: typeof consent === 'boolean' ? consent : undefined,
      required:
        typeof consentRequired === 'boolean' ? consentRequired : undefined,
    }))
export const setConsentStatus = async (status: ConsentStatus): Promise<void> =>
  browser.storage.local.set({
    consentRequired: status.required,
    consent: status.consent,
  })

type Enabled = boolean
export const waitForEnabled = () => waitForKey('enabled', true)
export const getEnabled = (): Promise<Enabled> =>
  browser.storage.local.get('enabled').then((_) => Boolean(_.enabled))
// The times of the last pauses, kept so that a heartbeat held up by a slow server
// can tell whether any of them lies between it and a later sample (#342).
const PAUSES_KEPT = 20
// One at a time, in the order asked: a pause reads the stored pauses before it
// writes, and a resume sent meanwhile must not be overtaken by it.
let enabledWrites: Promise<unknown> = Promise.resolve()
export const setEnabled = (enabled: Enabled): Promise<void> => {
  const write = enabledWrites.then(async () => {
    if (enabled) return browser.storage.local.set({ enabled })
    const { pauses } = await browser.storage.local.get('pauses')
    return browser.storage.local.set({
      enabled,
      pauses: [...(Array.isArray(pauses) ? pauses : []), Date.now()].slice(
        -PAUSES_KEPT,
      ),
    })
  })
  enabledWrites = write.catch(() => undefined)
  return write
}

export const getShowDomainTime = (): Promise<boolean> =>
  browser.storage.local
    .get('showDomainTime')
    .then((data) => data.showDomainTime === true)
export const setShowDomainTime = (showDomainTime: boolean) =>
  browser.storage.local.set({ showDomainTime })

type BaseUrl = string
export const getBaseUrl = (): Promise<BaseUrl | undefined> =>
  browser.storage.local
    .get('baseUrl')
    .then((_) => _.baseUrl as string | undefined)
export const setBaseUrl = (baseUrl: BaseUrl) =>
  browser.storage.local.set({ baseUrl })

export const getCaptureExclusions = async (): Promise<CaptureExclusions> => {
  const stored = await browser.storage.local.get('captureExclusions')
  const captureExclusions = stored.captureExclusions as
    | Partial<CaptureExclusions>
    | undefined
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is string =>
            typeof item === 'string' && item.trim() !== '',
        )
      : []
  return {
    hostnames: strings(captureExclusions?.hostnames),
    urlPrefixes: strings(captureExclusions?.urlPrefixes),
  }
}
export const setCaptureExclusions = (captureExclusions: CaptureExclusions) =>
  browser.storage.local.set({ captureExclusions })
export const watchCaptureExclusions = (cb: () => void | Promise<void>) =>
  watchKey('captureExclusions', cb)

type HeartbeatData = IEvent['data']
// Null for a page from before a pause that came before `at`, the time of the
// sample asking: the sample would otherwise extend that page's event over a
// short pause, and record time the user asked not to (#342). A sample taken
// before the pause may still extend it. Checked here because a slow heartbeat
// can be stored after the pause.
export const getHeartbeatData = (
  at: Date,
): Promise<HeartbeatData | null | undefined> =>
  browser.storage.local
    .get(['heartbeatData', 'heartbeatAt', 'pauses'])
    .then(({ heartbeatData, heartbeatAt, pauses }) =>
      // A pause in the future, if the clock was set back since, does not
      // separate them.
      Array.isArray(pauses) &&
      pauses.some(
        (pause) =>
          typeof pause === 'number' &&
          pause <= at.getTime() &&
          !(Number(heartbeatAt) > pause),
      )
        ? null
        : (heartbeatData as HeartbeatData | null | undefined),
    )
export const setHeartbeatData = (
  heartbeatData: HeartbeatData | null,
  at?: Date,
) =>
  browser.storage.local.set({
    heartbeatData,
    heartbeatAt: at?.getTime() ?? null,
  })
export const getHeartbeatTime = (): Promise<number | null | undefined> =>
  browser.storage.local
    .get('heartbeatAt')
    .then((_) => _.heartbeatAt as number | null | undefined)

type BrowserName = string
type StorageData = { [key: string]: any }
export const getBrowserName = (): Promise<BrowserName | undefined> =>
  browser.storage.local
    .get('browserName')
    .then((data: StorageData) => data.browserName as string | undefined)
export const setBrowserName = (browserName: BrowserName) =>
  setBucketName({ browserName })

// Whether the stored browser name was explicitly chosen in the settings page.
// Missing (legacy installs) means the name came from auto-detection, which
// lets getBrowser() repair the pre-fix Edge misdetection without ever
// overriding a user's explicit choice.
export const getBrowserNameUserSelected = (): Promise<boolean> =>
  browser.storage.local
    .get('browserNameUserSelected')
    .then((data: StorageData) => Boolean(data.browserNameUserSelected))
export const setBrowserNameUserSelected = (userSelected: boolean) =>
  browser.storage.local.set({ browserNameUserSelected: userSelected })

type Hostname = string
export const getHostname = (): Promise<Hostname | undefined> =>
  browser.storage.local
    .get('hostname')
    .then((data: StorageData) => data.hostname as string | undefined)
export const setHostname = (hostname: Hostname) => setBucketName({ hostname })

type ServerPort = number
export const getServerPort = (): Promise<ServerPort | undefined> =>
  browser.storage.local
    .get('serverPort')
    .then((data: StorageData) => data.serverPort as number | undefined)
export const setServerPort = (serverPort: ServerPort) =>
  browser.storage.local.set({ serverPort })

type ApiKey = string
export const getApiKey = (): Promise<ApiKey | undefined> =>
  browser.storage.local
    .get('apiKey')
    .then((data: StorageData) => data.apiKey as string | undefined)
export const setApiKey = (apiKey: ApiKey) =>
  browser.storage.local.set({ apiKey })

type ProfileName = string
export const getProfileName = (): Promise<ProfileName | undefined> =>
  browser.storage.local
    .get('profileName')
    .then((data: StorageData) => data.profileName as string | undefined)
export const setProfileName = (profileName: ProfileName) => {
  const trimmed = profileName.trim()
  // An empty name means "default profile": drop the key so heartbeats stay unchanged
  if (trimmed === '') return browser.storage.local.remove('profileName')
  return browser.storage.local.set({ profileName: trimmed })
}

// Opt-in: the referrer is only read and sent after the user enables it in the
// settings page and grants the optional permission it needs.
export const getReferrerEnabled = (): Promise<boolean> =>
  browser.storage.local
    .get('referrerEnabled')
    .then((data: StorageData) => Boolean(data.referrerEnabled))
export const setReferrerEnabled = (referrerEnabled: boolean) =>
  referrerEnabled
    ? browser.storage.local.set({ referrerEnabled: true })
    : browser.storage.local.remove('referrerEnabled')

export const getStripUrlPath = (): Promise<boolean> =>
  browser.storage.local
    .get('stripUrlPath')
    .then((data: StorageData) => data.stripUrlPath === true)
export const setStripUrlPath = (stripUrlPath: boolean) =>
  browser.storage.local.set({ stripUrlPath })

// When another browser profile was seen writing to the same bucket.
type SharedBucket = { seen: string[]; notified: boolean }
const SHARED_BUCKET_WINDOW = 10 * 60 * 1000
const recentSightings = (state: SharedBucket | undefined, now: Date) =>
  (state?.seen ?? []).filter(
    (seen) => now.getTime() - new Date(seen).getTime() < SHARED_BUCKET_WINDOW,
  )

// One sighting can be a profile that is just closing, so wait for the third.
export const isSharedBucketActive = (
  state: SharedBucket | undefined,
  now: Date,
) => recentSightings(state, now).length >= 3

export const getSharedBucket = (): Promise<SharedBucket | undefined> =>
  browser.storage.local
    .get('sharedBucket')
    .then((data: StorageData) => data.sharedBucket as SharedBucket | undefined)
export const addSharedBucketSighting = async (
  now: Date,
): Promise<{ firstWarning: boolean }> => {
  const before = await getSharedBucket()
  const seen = [...recentSightings(before, now), now.toISOString()].slice(-3)
  // Warn once per install; the popup keeps showing it while it lasts.
  const firstWarning = seen.length >= 3 && !before?.notified
  const notified = Boolean(before?.notified) || firstWarning
  await browser.storage.local.set({ sharedBucket: { seen, notified } })
  return { firstWarning }
}

// Another server has a bucket of its own, whatever was seen in the old one.
export const forgetSharedBucketSightings = async (): Promise<void> => {
  const before = await getSharedBucket()
  if (before)
    await browser.storage.local.set({ sharedBucket: { ...before, seen: [] } })
}

// Browser and hostname name the bucket. Under a new name, what was seen in the
// old bucket says nothing any more.
async function setBucketName(
  change: { browserName: BrowserName } | { hostname: Hostname },
) {
  const [key, value] = Object.entries(change)[0]
  const before = await browser.storage.local.get([key, 'sharedBucket'])
  const sharedBucket = before.sharedBucket as SharedBucket | undefined
  await browser.storage.local.set(
    sharedBucket && before[key] !== value
      ? { ...change, sharedBucket: { ...sharedBucket, seen: [] } }
      : change,
  )
}

type UrlInTitle = boolean
export const getUrlInTitle = (): Promise<UrlInTitle> =>
  browser.storage.local.get('urlInTitle').then((_) => Boolean(_.urlInTitle))
export const setUrlInTitle = (urlInTitle: UrlInTitle) =>
  browser.storage.local.set({ urlInTitle })
export const watchUrlInTitle = (
  cb: (urlInTitle: UrlInTitle | undefined) => void | Promise<void>,
) => watchKey('urlInTitle', cb)

// Show only the domain instead of the full URL. Key shared with the content
// script as DOMAIN_ONLY_KEY.
export const getUrlInTitleDomainOnly = (): Promise<boolean> =>
  browser.storage.local
    .get('urlInTitleDomainOnly')
    .then((_) => Boolean(_.urlInTitleDomainOnly))
export const setUrlInTitleDomainOnly = (urlInTitleDomainOnly: boolean) =>
  browser.storage.local.set({ urlInTitleDomainOnly })
export const watchUrlInTitleDomainOnly = (
  cb: (domainOnly: boolean | undefined) => void | Promise<void>,
) => watchKey('urlInTitleDomainOnly', cb)

// Whether titles in open Chromium tabs may still carry the URL, so we know to
// clean them up after the setting is turned off.
export const getUrlInTitleApplied = (): Promise<boolean> =>
  browser.storage.local
    .get('urlInTitleApplied')
    .then((_) => Boolean(_.urlInTitleApplied))
export const setUrlInTitleApplied = (urlInTitleApplied: boolean) =>
  browser.storage.local.set({ urlInTitleApplied })

// Persist ownership across extension reloads so disabling can clean up only
// Firefox prefixes that this extension actually wrote.
export const getFirefoxTitlePrefaces = (): Promise<Record<string, string>> =>
  browser.storage.local
    .get('firefoxTitlePrefaces')
    .then((_) => (_.firefoxTitlePrefaces as Record<string, string>) ?? {})
export const setFirefoxTitlePrefaces = (
  firefoxTitlePrefaces: Record<string, string>,
) => browser.storage.local.set({ firefoxTitlePrefaces })

type TrackOnlyWhenFocused = boolean
export const getTrackOnlyWhenFocused = (): Promise<TrackOnlyWhenFocused> =>
  browser.storage.local
    .get('trackOnlyWhenFocused')
    .then((data: StorageData) => Boolean(data.trackOnlyWhenFocused))
export const setTrackOnlyWhenFocused = (
  trackOnlyWhenFocused: TrackOnlyWhenFocused,
) => browser.storage.local.set({ trackOnlyWhenFocused })
