import browser from 'webextension-polyfill'
import {
  getApiKey,
  getBrowserName,
  setBrowserName,
  setBrowserNameUserSelected,
  getHostname,
  setHostname,
  setApiKey,
  getProfileName,
  setProfileName,
  getStripUrlPath,
  setStripUrlPath,
  getServerPort,
  setServerPort,
} from '../storage'
import { parseServerPort, serverBaseUrl } from '../background/serverUrl'
import config from '../config'
import { detectBrowser, getBrowser } from '../background/helpers'

let optionsReady = false

async function reloadExtension(): Promise<void> {
  browser.runtime.reload()

  // Close the settings popup on Chromium based browsers
  if (detectBrowser() !== 'firefox') {
    window.close()
  }
}

async function saveOptions(e: SubmitEvent): Promise<void> {
  e.preventDefault()
  if (!optionsReady) return

  const browserSelect = document.querySelector<HTMLSelectElement>('#browser')
  const customBrowserInput =
    document.querySelector<HTMLInputElement>('#customBrowser')
  if (!browserSelect) return

  let selectedBrowser = browserSelect.value
  if (selectedBrowser === 'other' && customBrowserInput?.value) {
    selectedBrowser = customBrowserInput.value.toLowerCase()
  }

  const hostnameInput = document.querySelector<HTMLInputElement>('#hostname')
  if (!hostnameInput) return

  const hostname = hostnameInput.value

  const apiKeyInput = document.querySelector<HTMLInputElement>('#apiKey')
  const apiKey = apiKeyInput?.value?.trim() ?? ''

  const serverPortInput =
    document.querySelector<HTMLInputElement>('#serverPort')
  const serverPortText = serverPortInput?.value?.trim() ?? ''
  const serverPort = parseServerPort(serverPortText)
  if (serverPortText && serverPort === undefined) {
    serverPortInput?.setCustomValidity('Enter a port between 1 and 65535')
    serverPortInput?.reportValidity()
    return
  }
  serverPortInput?.setCustomValidity('')

  const profileNameInput =
    document.querySelector<HTMLInputElement>('#profileName')
  const profileName = profileNameInput?.value ?? ''

  const stripUrlPathInput =
    document.querySelector<HTMLInputElement>('#stripUrlPath')
  const stripUrlPath = stripUrlPathInput?.checked ?? false

  const form = e.target as HTMLFormElement
  const button = form.querySelector<HTMLButtonElement>('button')
  if (!button) return

  button.textContent = 'Saving...'
  button.classList.remove('accept')

  try {
    const mediaCheckbox = document.querySelector<HTMLInputElement>(
      '#trackBackgroundMedia',
    )
    // Persist the URL privacy setting first: once capture is switched on, a
    // sample must never read the old value and publish full URLs.
    await setStripUrlPath(stripUrlPath)
    // Clear using the old client/bucket before changing identity or reloading.
    await browser.runtime.sendMessage({
      type: 'SET_MEDIA_CAPTURE',
      enabled: mediaCheckbox?.checked ?? false,
    })
    await setBrowserName(selectedBrowser)
    // Mark the name as explicitly chosen so the background repair in
    // getBrowser() never overrides it.
    await setBrowserNameUserSelected(true)
    await setHostname(hostname)
    await setProfileName(profileName)
    // Drop the last heartbeat only when the effective destination changes,
    // not when switching between blank and an explicit default port.
    if (
      serverBaseUrl(serverPort, config.isDevelopment) !==
      serverBaseUrl(await getServerPort(), config.isDevelopment)
    ) {
      await browser.storage.local.remove('heartbeatData')
    }
    if (serverPort !== undefined) {
      await setServerPort(serverPort)
    } else {
      await browser.storage.local.remove('serverPort')
    }
    if (apiKey) {
      await setApiKey(apiKey)
    } else {
      await browser.storage.local.remove('apiKey')
    }
    await reloadExtension()
    button.textContent = 'Save'
    button.classList.add('accept')
  } catch (error) {
    console.error('Failed to save options:', error)
    button.textContent = 'Error'
    button.classList.add('error')
  }
}

function toggleCustomBrowserInput(): void {
  const browserSelect = document.querySelector<HTMLSelectElement>('#browser')
  const customInput = document.querySelector<HTMLInputElement>('#customBrowser')

  if (browserSelect && customInput) {
    const isOther = browserSelect.value === 'other'
    customInput.style.display = isOther ? 'block' : 'none'
    customInput.required = isOther
  }
}

async function restoreOptions(): Promise<void> {
  try {
    // Before the first heartbeat nothing is stored yet (on Firefox, until
    // consent is given). Show the detected browser instead of the dropdown's
    // first option, which Save would otherwise persist as an explicit choice.
    const browserName = (await getBrowserName()) || (await getBrowser())
    const browserSelect = document.querySelector<HTMLSelectElement>('#browser')
    const customInput =
      document.querySelector<HTMLInputElement>('#customBrowser')

    if (browserSelect && customInput && browserName) {
      const standardBrowsers = Array.from(browserSelect.options).map(
        (opt) => opt.value,
      )
      if (!standardBrowsers.includes(browserName)) {
        browserSelect.value = 'other'
        customInput.style.display = 'block'
        customInput.value = browserName
        customInput.required = true
      } else {
        browserSelect.value = browserName
        customInput.style.display = 'none'
        customInput.required = false
      }
    }

    const hostname = await getHostname()
    const hostnameInput = document.querySelector<HTMLInputElement>('#hostname')
    if (hostnameInput && hostname !== undefined) {
      hostnameInput.value = hostname
    }

    const profileName = await getProfileName()
    const profileNameInput =
      document.querySelector<HTMLInputElement>('#profileName')
    if (profileNameInput && profileName !== undefined) {
      profileNameInput.value = profileName
    }

    const stripUrlPathInput =
      document.querySelector<HTMLInputElement>('#stripUrlPath')
    if (stripUrlPathInput) {
      stripUrlPathInput.checked = await getStripUrlPath()
    }

    const serverPort = await getServerPort()
    const serverPortInput =
      document.querySelector<HTMLInputElement>('#serverPort')
    if (serverPortInput && serverPort !== undefined) {
      serverPortInput.value = String(serverPort)
    }

    const { trackBackgroundMedia } = await browser.storage.local.get(
      'trackBackgroundMedia',
    )
    const mediaCheckbox = document.querySelector<HTMLInputElement>(
      '#trackBackgroundMedia',
    )
    if (mediaCheckbox) mediaCheckbox.checked = trackBackgroundMedia === true

    const apiKey = await getApiKey()
    const apiKeyInput = document.querySelector<HTMLInputElement>('#apiKey')
    if (apiKeyInput && apiKey !== undefined) {
      apiKeyInput.value = apiKey
    }
  } catch (error) {
    console.error('Failed to restore options:', error)
    throw error
  }
}

// The desktop hint points at a config file that does not exist on Android, so
// point mobile users at the on-device ActivityWatch app instead.
async function updateApiKeyHintForPlatform(): Promise<void> {
  const hint = document.querySelector<HTMLElement>('#apiKeyHint')
  if (!hint) return

  try {
    const platform = await browser.runtime.getPlatformInfo()
    if (platform.os === 'android') {
      hint.textContent =
        'Found in ActivityWatch for Android under Misc > API Authentication'
    }
  } catch (error) {
    console.error('Failed to read platform info:', error)
  }
}

async function initializeOptions(): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )
  if (button) button.disabled = true

  try {
    await restoreOptions()
    // Await the hint so the form is not enabled with the desktop wording still
    // showing on Android (the lookup used to be fired and forgotten).
    await updateApiKeyHintForPlatform()
    optionsReady = true
    if (button) button.disabled = false
  } catch (error) {
    console.error('Failed to initialize options:', error)
    if (button) {
      button.textContent = 'Error loading settings'
      button.classList.add('error')
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void initializeOptions()
  toggleCustomBrowserInput()
})

document
  .querySelector('#browser')
  ?.addEventListener('change', toggleCustomBrowserInput)
// A rejected port sets a custom validity error; clear it on edit, or the
// browser keeps blocking submit before saveOptions can run again.
document
  .querySelector<HTMLInputElement>('#serverPort')
  ?.addEventListener('input', (e) =>
    (e.target as HTMLInputElement).setCustomValidity(''),
  )
const form = document.querySelector('form')
if (form) {
  form.addEventListener('submit', (e: Event) => {
    e.preventDefault()
    saveOptions(e as SubmitEvent)
  })
}
