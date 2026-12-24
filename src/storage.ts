import { IEvent } from 'aw-client'
import browser from 'webextension-polyfill'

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

type SyncStatus = { success?: boolean; date?: string }
export const getSyncStatus = (): Promise<SyncStatus> =>
  browser.storage.local
    .get(['lastSyncSuccess', 'lastSuccessfulSync'])
    .then(({ lastSyncSuccess, lastSuccessfulSync }) => ({
      success:
        lastSyncSuccess === undefined
          ? lastSyncSuccess
          : Boolean(lastSyncSuccess),
      date:
        lastSuccessfulSync === undefined
          ? lastSuccessfulSync
          : String(lastSuccessfulSync),
    }))
// Use a new key: legacy `lastSync` includes failed attempts and cannot reliably
// tell us when data last reached the server. After upgrading, the date stays
// unknown until a successful send; subsequent failures leave that date alone.
export const setSyncStatus = (lastSyncSuccess: boolean) =>
  browser.storage.local.set(
    lastSyncSuccess
      ? { lastSyncSuccess, lastSuccessfulSync: new Date().toISOString() }
      : { lastSyncSuccess },
  )
export const watchSyncSuccess = (
  cb: (success: boolean | undefined) => void | Promise<void>,
) => watchKey('lastSyncSuccess', cb)
export const watchSyncDate = (
  cb: (date: string | undefined) => void | Promise<void>,
) => watchKey('lastSuccessfulSync', cb)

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
export const setEnabled = (enabled: Enabled) =>
  browser.storage.local.set({ enabled })

type BaseUrl = string
export const getBaseUrl = (): Promise<BaseUrl | undefined> =>
  browser.storage.local
    .get('baseUrl')
    .then((_) => _.baseUrl as string | undefined)
export const setBaseUrl = (baseUrl: BaseUrl) =>
  browser.storage.local.set({ baseUrl })

type HeartbeatData = IEvent['data']
export const getHeartbeatData = (): Promise<HeartbeatData | undefined> =>
  browser.storage.local
    .get('heartbeatData')
    .then((_) => _.heartbeatData as HeartbeatData | undefined)
export const setHeartbeatData = (heartbeatData: HeartbeatData) =>
  browser.storage.local.set({ heartbeatData })

type BrowserName = string
type StorageData = { [key: string]: any }
export const getBrowserName = (): Promise<BrowserName | undefined> =>
  browser.storage.local
    .get('browserName')
    .then((data: StorageData) => data.browserName as string | undefined)
export const setBrowserName = (browserName: BrowserName) =>
  browser.storage.local.set({ browserName })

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
export const setHostname = (hostname: Hostname) =>
  browser.storage.local.set({ hostname })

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

// Signs that another browser profile writes to the same bucket.
type SharedBucket = { count: number; lastSeen: string; notified: boolean }
const SHARED_BUCKET_MEMORY = 10 * 60 * 1000
const isRecent = (state: SharedBucket, now: Date) =>
  now.getTime() - new Date(state.lastSeen).getTime() < SHARED_BUCKET_MEMORY

// One sighting can be a profile that is just closing, so wait for the third.
export const isSharedBucketActive = (
  state: SharedBucket | undefined,
  now: Date,
) => state !== undefined && state.count >= 3 && isRecent(state, now)

export const getSharedBucket = (): Promise<SharedBucket | undefined> =>
  browser.storage.local
    .get('sharedBucket')
    .then((data: StorageData) => data.sharedBucket as SharedBucket | undefined)
export const addSharedBucketSighting = async (
  now: Date,
): Promise<{ firstWarning: boolean }> => {
  const before = await getSharedBucket()
  const count = before && isRecent(before, now) ? before.count + 1 : 1
  const state = { count, lastSeen: now.toISOString(), notified: false }
  // Warn once per install; the popup keeps showing it while it lasts.
  const active = isSharedBucketActive(state, now)
  state.notified = Boolean(before?.notified) || active
  await browser.storage.local.set({ sharedBucket: state })
  return { firstWarning: active && !before?.notified }
}
