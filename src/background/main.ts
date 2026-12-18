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
  loadApiKey,
  trackHostnameLookup,
} from './client'
import { getIsConsentRequired, installAction } from './consent'
import { createMediaCapture } from './media'
import {
  getConsentStatus,
  getHostname,
  setBaseUrl,
  setConsentStatus,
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
    if (detectedHostname !== undefined) {
      await setHostname(detectedHostname)
    }
  }
}

/** Init */
console.info('Starting...')

console.debug('Creating client')
const client = getClient()
const clientReady = loadApiKey(client)
const media = createMediaCapture(client)

// Register synchronously so service-worker wakeups deliver control changes.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if ('enabled' in changes || 'trackBackgroundMedia' in changes) {
    void media.settingsChanged()
  }
})

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  // Start before enabling, so every heartbeat sent once enabled waits for it.
  const hostnameDetected = trackHostnameLookup(
    clientReady.then(() => autodetectHostname(client)),
  )
  const { consent } = await getConsentStatus()
  const isConsentRequired = await getConsentRequired()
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
    await setConsentStatus({ consent, required: true })
    await browser.tabs.create({
      active: true,
      url: browser.runtime.getURL('src/consent/index.html'),
    })
  }

  await hostnameDetected
})

console.debug('Creating alarms and tab listeners')
browser.alarms.create(config.heartbeat.alarmName, {
  periodInMinutes: Math.floor(config.heartbeat.intervalInSeconds / 60),
})
browser.alarms.onAlarm.addListener(async (alarm) => {
  await clientReady
  await Promise.all([
    heartbeatAlarmListener(client)(alarm),
    alarm.name === config.heartbeat.alarmName ? media.sample() : undefined,
  ])
})
browser.tabs.onActivated.addListener(async (activeInfo) => {
  await clientReady
  return tabActivatedListener(client)(activeInfo)
})
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await clientReady
  return tabUpdatedListener(client)(tabId, changeInfo, tab)
})

console.debug('Setting base url')
clientReady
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
