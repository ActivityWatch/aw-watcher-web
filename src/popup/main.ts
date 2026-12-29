import browser from 'webextension-polyfill'
import config from '../config'
import { applyI18n, t } from '../i18n'
import { AWClient, FetchError } from 'aw-client'
import { getBucketId } from '../background/client'
import { getBrowser } from '../background/helpers'
import { buildDomainTimeQuery, formatDuration } from './domain-time'
import {
  getBaseUrl,
  getConsentStatus,
  getEnabled,
  getSyncStatus,
  setEnabled,
  watchSyncDate,
  watchSyncErrorStatus,
  watchSyncSuccess,
  getBrowserName,
  getHostname,
  getProfileName,
  getSharedBucket,
  isSharedBucketActive,
  getApiKey,
  getShowDomainTime,
  getSyncErrorStatus,
} from '../storage'
import { connectionHint } from './connectionHint'
import { createSettingsOpener } from './settings'

function setConnected(connected: boolean | undefined) {
  const connectedColor = connected ? '#00AA00' : '#FF0000'
  const connectedCharacter = connected ? '✔' : '✖'
  const connectedIcon = document.getElementById('status-connected-icon')!
  if (!connectedIcon) throw Error('Connected icon is not defined')
  connectedIcon.innerHTML = connectedCharacter
  connectedIcon.style.setProperty('color', connectedColor)
}

// Storage events come in pairs (status, then flag) and each one renders from a
// fresh read, so only the newest render may write.
let hintRender = 0

async function setConnectionHint() {
  const render = ++hintRender
  const hint = document.getElementById('status-connection-hint')
  if (!hint) throw Error('Connection hint is not defined')
  const [{ success }, baseUrl, status, consentStatus] = await Promise.all([
    getSyncStatus(),
    getBaseUrl(),
    getSyncErrorStatus(),
    getConsentStatus(),
  ])
  const consentPending = Boolean(
    consentStatus.required && !consentStatus.consent,
  )
  if (render !== hintRender) return
  const text = connectionHint(baseUrl, success, status, consentPending)
  hint.textContent = text ?? ''
  hint.hidden = text === undefined
}

function setSyncDate(date: string | undefined) {
  const lastSyncString = date
    ? new Date(date).toLocaleString()
    : t('popupLastSyncNever', 'never')
  const statusLastSync = document.getElementById('status-last-sync')
  if (!statusLastSync) throw Error('Status last sync is not defined')
  statusLastSync.textContent = lastSyncString
}

async function renderSharedBucketWarning(enabled: boolean) {
  const warning = document.getElementById('shared-bucket-warning')
  if (!warning) throw Error('Shared bucket warning is not defined')
  warning.hidden = !(
    enabled && isSharedBucketActive(await getSharedBucket(), new Date())
  )
}

async function renderStatus() {
  const baseUrl = await getBaseUrl()
  const enabled = await getEnabled()
  const syncStatus = await getSyncStatus()
  const consentStatus = await getConsentStatus()
  const browserName = await getBrowserName()
  const hostname = await getHostname()
  const profileName = await getProfileName()

  // Enabled checkbox
  const enabledCheckbox = document.getElementById('status-enabled-checkbox')
  if (!(enabledCheckbox instanceof HTMLInputElement))
    throw Error('Enable checkbox is not an input')
  enabledCheckbox.checked = enabled

  // Consent Button
  const showConsentBtn = document.getElementById('status-consent-btn')
  if (!(showConsentBtn instanceof HTMLButtonElement))
    throw Error('Show consent button is not a button')

  if (!consentStatus.required || consentStatus.consent) {
    enabledCheckbox.removeAttribute('disabled')
    showConsentBtn.style.setProperty('display', 'none')
  } else {
    enabledCheckbox.setAttribute('disabled', '')
    showConsentBtn.style.setProperty('display', 'inline-block')
  }

  // Connected
  setConnected(syncStatus.success)
  setConnectionHint()
  watchSyncSuccess((success) => {
    setConnected(success)
    setConnectionHint()
  })
  // A failure that changes from "unreachable" to HTTP 401 leaves the sync flag
  // false, so its change event never fires: refresh on the status too.
  watchSyncErrorStatus(() => setConnectionHint())

  // Last sync
  setSyncDate(syncStatus.date)
  watchSyncDate(setSyncDate)

  await renderSharedBucketWarning(enabled)

  // Testing
  if (config.isDevelopment) {
    const element = document.getElementById('testing-notice')!
    element.textContent = t(
      'popupTestingNotice',
      'Extension is running in testing mode',
    )
    element.style.setProperty('color', '#F60')
    element.style.setProperty('font-size', '1.2em')
  }

  // Set webUI button link
  const webuiLink = document.getElementById('webui-link')
  if (!(webuiLink instanceof HTMLAnchorElement))
    throw Error('Web UI link is not an anchor')
  webuiLink.href = baseUrl ?? '#'

  // Browser name
  const browserNameElement = document.getElementById('status-browser')
  if (!(browserNameElement instanceof HTMLElement))
    throw Error('Browser name element is not defined')
  browserNameElement.innerText =
    browserName ?? t('popupValueUnknown', 'unknown')

  // Hostname
  const hostnameElement = document.getElementById('status-hostname')
  if (!(hostnameElement instanceof HTMLElement))
    throw Error('Hostname element is not defined')
  hostnameElement.innerText = hostname ?? t('popupValueUnknown', 'unknown')

  // Profile
  const profileElement = document.getElementById('status-profile')
  if (!(profileElement instanceof HTMLElement))
    throw Error('Profile element is not defined')
  profileElement.innerText = profileName ?? t('popupValueDefault', 'default')
}

async function renderDomainTime() {
  const line = document.getElementById('domain-time')!
  try {
    if (!(await getShowDomainTime())) return
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    })
    const request = buildDomainTimeQuery(await getBucketId(), tab?.url, {
      browser: await getBrowser(),
      hostname: await getHostname(),
    })
    if (!request) return

    line.hidden = false
    line.textContent = t(
      'popupDomainTimeLoading',
      'Today on $1: loading…',
      request.hostname,
    )
    line.title = t(
      'popupDomainTimeTooltip',
      'Time this browser was in front with this site open, while you were not away, as the web UI counts it. Updated when the popup opens.',
    )
    const client = new AWClient('aw-popup', {
      testing: config.isDevelopment,
      baseURL: await getBaseUrl(),
      token: await getApiKey(),
      timeout: 5000,
    })
    const [seconds] = await client.query(request.timeperiods, request.query)
    if (
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      seconds < 0
    ) {
      throw Error('Invalid duration returned by server')
    }
    line.textContent = t('popupDomainTimeValue', 'Today on $1: $2', [
      request.hostname,
      formatDuration(seconds),
    ])
  } catch (error) {
    if (!line.hidden)
      line.textContent =
        error instanceof FetchError && error.response.status === 403
          ? t(
              'popupDomainTimeDenied',
              'Time today unavailable — server denied query access (see settings).',
            )
          : t(
              'popupDomainTimeUnavailable',
              'Time today unavailable — check the ActivityWatch server.',
            )
    console.warn('Unable to load time on current site:', error)
  }
}

function domListeners() {
  const enabledCheckbox = document.getElementById('status-enabled-checkbox')
  if (!(enabledCheckbox instanceof HTMLInputElement))
    throw Error('Enable checkbox is not an input')
  enabledCheckbox.addEventListener('change', async () => {
    const enabled = enabledCheckbox.checked
    setEnabled(enabled)
    renderSharedBucketWarning(enabled)
  })

  const consentButton = document.getElementById('status-consent-btn')!
  consentButton.addEventListener('click', () => {
    browser.tabs.create({
      active: true,
      url: browser.runtime.getURL('src/consent/index.html'),
    })
  })

  const settingsButton = document.getElementById('settings-btn')
  if (!(settingsButton instanceof HTMLAnchorElement))
    throw Error('Settings button is not a link')
  const openSettings = createSettingsOpener(getPlatformOs, {
    openOptionsPage: browser.runtime.openOptionsPage,
    getURL: (path) => browser.runtime.getURL(path),
    createTab: (properties) => browser.tabs.create(properties),
  })
  settingsButton.addEventListener('click', (event) => {
    event.preventDefault()
    void openSettings().catch((error) =>
      console.error('Failed to open settings page:', error),
    )
  })
}

async function getPlatformOs(): Promise<string | undefined> {
  try {
    const platform = await browser.runtime.getPlatformInfo()
    return platform.os
  } catch (error) {
    console.warn(
      'Could not read platform info, opening settings in a tab:',
      error,
    )
    return undefined
  }
}

async function initSupportNudge() {
  const nudge = document.getElementById('support-nudge')
  if (!nudge) return

  let dismissed = false
  try {
    const result = await browser.storage.local.get('supportNudgeDismissed')
    dismissed = Boolean(result.supportNudgeDismissed)
  } catch (error) {
    console.error('Failed to read support nudge state:', error)
  }
  if (dismissed) return

  nudge.style.removeProperty('display')

  const dismiss = document.getElementById('support-nudge-dismiss')
  dismiss?.addEventListener('click', async () => {
    // Hide first so a failed persist still honors the click this session.
    nudge.style.setProperty('display', 'none')
    try {
      await browser.storage.local.set({ supportNudgeDismissed: true })
    } catch (error) {
      console.error('Failed to persist support nudge dismissal:', error)
    }
  })
}

applyI18n(document)
renderStatus()
domListeners()
initSupportNudge()
void renderDomainTime()
