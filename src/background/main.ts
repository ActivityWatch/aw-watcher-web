import browser from 'webextension-polyfill'
import config from '../config'
import {
  heartbeatAlarmListener,
  sendInitialHeartbeat,
  tabActivatedListener,
  tabUpdatedListener,
} from './heartbeat'
import { getClient, detectHostname, loadClientSettings } from './client'
import { getIsConsentRequired, installAction } from './consent'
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
      setHostname(detectedHostname)
    }
  }
}

/** Init */
console.info('Starting...')

console.debug('Creating client')
const client = getClient()
let serverResolved = false
let discoveryInFlight: Promise<void> | null = null

/**
 * Resolve the server URL and load settings. If no server answered at startup
 * (e.g. browser launched before aw-tauri), later events retry discovery until
 * a server responds.
 */
function ensureClientReady(): Promise<void> {
  if (serverResolved) return Promise.resolve()
  if (discoveryInFlight) return discoveryInFlight
  discoveryInFlight = loadClientSettings(client)
    .then(async (result) => {
      serverResolved = result.source !== 'unresolved'
      await setBaseUrl(client.baseURL)
    })
    .finally(() => {
      discoveryInFlight = null
    })
  return discoveryInFlight
}

const clientReady = ensureClientReady()

browser.runtime.onInstalled.addListener(async ({ reason }) => {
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

  await ensureClientReady()
  await autodetectHostname(client)
})

console.debug('Creating alarms and tab listeners')
browser.alarms.create(config.heartbeat.alarmName, {
  periodInMinutes: Math.floor(config.heartbeat.intervalInSeconds / 60),
})
browser.alarms.onAlarm.addListener(async (alarm) => {
  await ensureClientReady()
  return heartbeatAlarmListener(client)(alarm)
})
browser.tabs.onActivated.addListener(async (activeInfo) => {
  await ensureClientReady()
  return tabActivatedListener(client)(activeInfo)
})
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureClientReady()
  return tabUpdatedListener(client)(tabId, changeInfo, tab)
})

console.debug('Setting base url')
clientReady
  .then(() =>
    console.debug('Waiting for enable before sending initial heartbeat'),
  )
  .then(waitForEnabled)
  .then(() => sendInitialHeartbeat(client))
  .then(() => console.info('Started successfully'))
  .catch((err) => console.error('Failed to initialize extension:', err))

/**
 * Keep the service worker alive using Offscreen API to prevent Chrome's termination.
 */
async function setupOffscreen() {
  const _chrome = (globalThis as any).chrome
  if (typeof _chrome === 'undefined' || !_chrome.offscreen) return

  if (await _chrome.offscreen.hasDocument()) return

  try {
    await _chrome.offscreen.createDocument({
      url: 'src/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Keep service worker alive for heartbeat packets',
    })
  } catch (e) {
    console.error('Failed to create offscreen document:', e)
  }
}

browser.runtime.onMessage.addListener((message: any) => {
  if (message.type === 'KEEP_ALIVE') {
    return Promise.resolve({ status: 'ok' })
  }
  return undefined
})

// Initialize on startup and installation
browser.runtime.onStartup.addListener(setupOffscreen)
browser.runtime.onInstalled.addListener(setupOffscreen)

setupOffscreen()
