import browser from 'webextension-polyfill'
import config from '../config'
import {
  heartbeatAlarmListener,
  sendInitialHeartbeat,
  tabActivatedListener,
  tabUpdatedListener,
} from './heartbeat'
import {
  getClient,
  detectHostname,
  loadClientSettings,
  trackHostnameLookup,
} from './client'
import { setupUrlInTitle } from './urlInTitle'
import { getIsConsentRequired, installAction } from './consent'
import { createMediaCapture } from './media'
import {
  getConsentStatus,
  getHostname,
  setBaseUrl,
  setEnabled,
  setHostname,
  waitForEnabled,
} from '../storage'

function getConsentRequired() {
  return getIsConsentRequired(config.requireConsent, () =>
    browser.storage.managed.get('consentOfflineDataCollection'),
  )
}

async function autodetectHostname(client: ReturnType<typeof getClient>) {
  const hostname = await getHostname()
  if (hostname === undefined) {
    const detectedHostname = await detectHostname(client)
    // A hostname the user saved while the request was in flight wins.
    if (detectedHostname !== undefined && (await getHostname()) === undefined) {
      await setHostname(detectedHostname)
    }
  }
}

/** Init */
console.info('Starting...')

console.debug('Creating client')
const client = getClient()
const clientReady = loadClientSettings(client)
// Detect on every start, not only on install/update: if aw-server was not
// running at install time, events would otherwise keep going to the
// hostname-less bucket. getBucketId() waits for this lookup, and a failure
// must not block heartbeats.
const hostnameReady = trackHostnameLookup(
  clientReady
    .then(() => autodetectHostname(client))
    .catch((err) => console.error('Hostname detection failed:', err)),
)
// Start the consent check at module load, not inside onInstalled: startup and
// browser events can run before that listener finishes (or even starts).
const consentReady = (async () => {
  const isConsentRequired = await getConsentRequired()
  // An existing consent page may be accepted while managed storage is pending.
  let { consent } = await getConsentStatus()
  if (installAction(isConsentRequired, consent) === 'show-consent') {
    // Never write a consent snapshot back: an already-open page can accept
    // concurrently. If its enable write races our pause, acceptance wins.
    await browser.storage.local.set({ consentRequired: true })
    await setEnabled(false)
    ;({ consent } = await getConsentStatus())
    if (consent === true) await setEnabled(true)
  }
  return { consent, isConsentRequired }
})()
const media = createMediaCapture(client)

// Register synchronously so service-worker wakeups deliver control changes.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if ('enabled' in changes || 'trackBackgroundMedia' in changes) {
    void media.settingsChanged()
  }
})

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  const { consent, isConsentRequired } = await consentReady
  if (installAction(isConsentRequired, consent) === 'enable') {
    if (!isConsentRequired) console.info('Consent is not required')
    else if (consent) console.info('Consent required but already accepted')
    // Updates (including browser updates) must not override an explicit pause.
    // Read raw storage: getEnabled() also returns false for a missing value.
    const { enabled } = await browser.storage.local.get('enabled')
    if (reason === 'install' || enabled !== false) {
      console.debug('Enabling the extension')
      await setEnabled(true)
    }
  } else {
    console.info('Consent is required...opening consent tab')
    // consentReady has paused collection; the consent page re-enables it.
    await browser.tabs.create({
      active: true,
      url: browser.runtime.getURL('src/consent/index.html'),
    })
  }

  await hostnameReady
})

console.debug('Creating alarms and tab listeners')
browser.alarms.create(config.heartbeat.alarmName, {
  periodInMinutes: Math.floor(config.heartbeat.intervalInSeconds / 60),
})
browser.alarms.onAlarm.addListener(async (alarm) => {
  await Promise.all([clientReady, consentReady])
  await Promise.all([
    heartbeatAlarmListener(client)(alarm),
    alarm.name === config.heartbeat.alarmName ? media.sample() : undefined,
  ])
})
browser.tabs.onActivated.addListener(async (activeInfo) => {
  await Promise.all([clientReady, consentReady])
  return tabActivatedListener(client)(activeInfo)
})
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await Promise.all([clientReady, consentReady])
  return tabUpdatedListener(client)(tabId, changeInfo, tab)
})

console.debug('Setting up URL in window title')
setupUrlInTitle()

console.debug('Setting base url')
Promise.all([clientReady, consentReady])
  .then(() => setBaseUrl(client.baseURL))
  .then(() =>
    console.debug('Waiting for enable before sending initial heartbeat'),
  )
  .then(waitForEnabled)
  .then(() => Promise.all([sendInitialHeartbeat(client), media.sample()]))
  .then(() => console.info('Started successfully'))
  .catch((err) => console.error('Failed to initialize extension:', err))

/**
 * Keep the service worker alive using Offscreen API to prevent Chrome's termination.
 */
let creating: Promise<void> | null = null // A global promise to avoid concurrency issues

async function setupOffscreen() {
  const _chrome = (globalThis as any).chrome
  if (typeof _chrome === 'undefined' || !_chrome.offscreen) return

  if (await _chrome.offscreen.hasDocument()) return

  try {
    if (creating) {
      await creating
    } else {
      creating = _chrome.offscreen.createDocument({
        url: 'src/offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Keep service worker alive for heartbeat packets',
      })
      await creating
      creating = null
    }
  } catch (e) {
    creating = null
    console.error('Failed to create offscreen document:', e)
  }
}

browser.runtime.onMessage.addListener((message: any) => {
  if (
    message.type === 'SET_MEDIA_CAPTURE' &&
    typeof message.enabled === 'boolean'
  ) {
    // Settings waits for this acknowledgement before reload, so opt-out can
    // clear the old bucket even when browser/hostname settings also change.
    return clientReady.then(async () => {
      await browser.storage.local.set({
        trackBackgroundMedia: message.enabled,
      })
      await media.settingsChanged()
      return { status: 'ok' }
    })
  }
  if (message.type === 'KEEP_ALIVE') {
    return Promise.resolve({ status: 'ok' })
  }
  return undefined
})

// Initialize on startup and installation
browser.runtime.onStartup.addListener(setupOffscreen)
browser.runtime.onInstalled.addListener(setupOffscreen)

setupOffscreen()
