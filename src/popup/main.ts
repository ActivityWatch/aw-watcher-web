import browser from 'webextension-polyfill'
import config from '../config'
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
  getSyncErrorStatus,
} from '../storage'
import { connectionHint } from './connectionHint'
import { openSettingsPage } from './settings'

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
  const lastSyncString = date ? new Date(date).toLocaleString() : 'never'
  const statusLastSync = document.getElementById('status-last-sync')
  if (!statusLastSync) throw Error('Status last sync is not defined')
  statusLastSync.innerHTML = lastSyncString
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

  // Testing
  if (config.isDevelopment) {
    const element = document.getElementById('testing-notice')!
    element.innerHTML = 'Extension is running in testing mode'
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
  browserNameElement.innerText = browserName ?? 'unknown'

  // Hostname
  const hostnameElement = document.getElementById('status-hostname')
  if (!(hostnameElement instanceof HTMLElement))
    throw Error('Hostname element is not defined')
  hostnameElement.innerText = hostname ?? 'unknown'

  // Profile
  const profileElement = document.getElementById('status-profile')
  if (!(profileElement instanceof HTMLElement))
    throw Error('Profile element is not defined')
  profileElement.innerText = profileName ?? 'default'
}

function domListeners() {
  const enabledCheckbox = document.getElementById('status-enabled-checkbox')
  if (!(enabledCheckbox instanceof HTMLInputElement))
    throw Error('Enable checkbox is not an input')
  enabledCheckbox.addEventListener('change', async () => {
    const enabled = enabledCheckbox.checked
    setEnabled(enabled)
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
  settingsButton.addEventListener('click', (event) => {
    event.preventDefault()
    openSettingsPage({
      openOptionsPage: browser.runtime.openOptionsPage,
      getURL: (path) => browser.runtime.getURL(path),
      createTab: (properties) => browser.tabs.create(properties),
    }).catch((error) => console.error('Failed to open settings page:', error))
  })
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

renderStatus()
domListeners()
initSupportNudge()
