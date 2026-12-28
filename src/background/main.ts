import browser from 'webextension-polyfill'
import config from '../config'
import {
  heartbeatAlarmListener,
  restoreTabTitles,
  sendInitialHeartbeat,
  tabActivatedListener,
  tabRemovedListener,
  tabUpdatedListener,
} from './heartbeat'
import {
  defaultServerAnswers,
  getClient,
  detectHostname,
  loadClientSettings,
  trackHostnameLookup,
} from './client'
import type { ServerUrlSource } from './serverUrl'
import { setupUrlInTitle } from './urlInTitle'
import { getIsConsentRequired, installAction } from './consent'
import {
  getBaseUrl,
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
let serverSource: ServerUrlSource = 'unresolved'
let discoveryInFlight: Promise<void> | null = null
// Tab events come many times per page load. While no server answers, look for one at
// most this often, so they don't each wait for (and send) six probes.
const DISCOVERY_RETRY_MS = 30_000
let nextDiscoveryAt = 0
let hostnameReady: Promise<void> | undefined

// Detect on every start, not only on install/update: if aw-server was not
// running at install time, events would otherwise keep going to the
// hostname-less bucket. getBucketId() waits for this lookup, and a failure
// must not block heartbeats.
const lookUpHostname = () =>
  trackHostnameLookup(
    autodetectHostname(client).catch((err) =>
      console.error('Hostname detection failed:', err),
    ),
  )

/**
 * Resolve the server URL and load settings. If no server answered at startup
 * (e.g. browser launched before aw-tauri), later events retry discovery until
 * a server responds. A server found on a fallback port is kept only until one
 * answers on the default port. The other fallback ports are not searched again:
 * a program that takes an earlier one must not pull the extension over.
 */
function ensureClientReady(): Promise<void> {
  if (serverSource === 'configured' || serverSource === 'default') {
    return Promise.resolve()
  }
  if (discoveryInFlight) return discoveryInFlight
  if (Date.now() < nextDiscoveryAt) return Promise.resolve()
  const search =
    serverSource === 'discovered'
      ? defaultServerAnswers()
      : Promise.resolve(true)
  discoveryInFlight = search
    .then(async (needed) => {
      if (!needed) {
        nextDiscoveryAt = Date.now() + DISCOVERY_RETRY_MS
        return
      }
      serverSource = (
        await loadClientSettings(client, serverSource === 'discovered')
      ).source
      nextDiscoveryAt = Date.now() + DISCOVERY_RETRY_MS
      // The last heartbeat belongs to the server it went to. Drop it when discovery
      // switches servers, as the settings page does, so heartbeat() doesn't replay a
      // stale page into the new one.
      if ((await getBaseUrl()) !== client.baseURL) {
        await browser.storage.local.remove('heartbeatData')
      }
      await setBaseUrl(client.baseURL)
      // Once at startup, and again when a server turns up later: the first
      // lookup had nobody to ask.
      if (serverSource !== 'unresolved' || !hostnameReady) {
        hostnameReady = lookUpHostname()
      }
    })
    .finally(() => {
      discoveryInFlight = null
    })
  return discoveryInFlight
}

const clientReady = ensureClientReady()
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

  await clientReady.catch(() => undefined)
  await hostnameReady
})

const titlesReady = restoreTabTitles(browser.storage.session)
const ready = Promise.all([clientReady, consentReady, titlesReady])

console.debug('Creating alarms and tab listeners')
browser.alarms.create(config.heartbeat.alarmName, {
  periodInMinutes: Math.floor(config.heartbeat.intervalInSeconds / 60),
})
// The listeners wait for the server themselves, after they have noted what the
// event was about: waiting here would let a page seen while paused be sent once
// tracking resumes. Consent is settled first, so the pause is already in effect.
browser.alarms.onAlarm.addListener(async (alarm) => {
  await Promise.all([consentReady, titlesReady])
  return heartbeatAlarmListener(client, ensureClientReady)(alarm)
})
browser.tabs.onActivated.addListener(async (activeInfo) => {
  await Promise.all([consentReady, titlesReady])
  return tabActivatedListener(client, ensureClientReady)(activeInfo)
})
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await Promise.all([consentReady, titlesReady])
  return tabUpdatedListener(client, ensureClientReady)(tabId, changeInfo, tab)
})
browser.tabs.onRemoved.addListener(async (tabId) => {
  await ready
  tabRemovedListener(tabId)
})

console.debug('Setting up URL in window title')
setupUrlInTitle()

console.debug('Setting base url')
ready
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
  if (message.type === 'KEEP_ALIVE') {
    return Promise.resolve({ status: 'ok' })
  }
  return undefined
})

// Initialize on startup and installation
browser.runtime.onStartup.addListener(setupOffscreen)
browser.runtime.onInstalled.addListener(setupOffscreen)

setupOffscreen()
