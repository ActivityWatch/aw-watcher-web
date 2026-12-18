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
  getCaptureExclusions,
  setCaptureExclusions,
} from '../storage'
import { detectBrowser } from '../background/helpers'
import {
  parseExclusionLines,
  parseHostnameRule,
  parseUrlPrefix,
} from '../capture-exclusions'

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

  const profileNameInput =
    document.querySelector<HTMLInputElement>('#profileName')
  const profileName = profileNameInput?.value ?? ''

  const form = e.target as HTMLFormElement
  const button = form.querySelector<HTMLButtonElement>('button')
  if (!button) return

  button.textContent = 'Saving...'
  button.classList.remove('accept')

  const hostnameLines = parseExclusionLines(
    document.querySelector<HTMLTextAreaElement>('#excludedHostnames')?.value ??
      '',
  )
  const validHostnames = hostnameLines.filter(
    (line) => parseHostnameRule(line) !== null,
  )
  const invalidHostnames = hostnameLines.filter(
    (line) => parseHostnameRule(line) === null,
  )
  const exclusionWarning =
    document.querySelector<HTMLParagraphElement>('#exclusionWarning')
  if (invalidHostnames.length > 0) {
    // Refuse to save rather than store rules that can never match: the user
    // would otherwise believe the site is excluded while it keeps being sent.
    if (exclusionWarning) {
      exclusionWarning.textContent =
        `Not saved — these hostname lines are not bare hosts: ` +
        `${invalidHostnames.join(', ')}. Use a hostname like example.com ` +
        `(optionally prefixed with *. for subdomains).`
      exclusionWarning.hidden = false
    }
    button.textContent = 'Fix hostnames'
    button.classList.add('error')
    return
  }
  const prefixLines = parseExclusionLines(
    document.querySelector<HTMLTextAreaElement>('#excludedUrlPrefixes')
      ?.value ?? '',
  )
  const validPrefixes = prefixLines.filter(
    (line) => parseUrlPrefix(line) !== null,
  )
  const invalidPrefixes = prefixLines.filter(
    (line) => parseUrlPrefix(line) === null,
  )
  if (invalidPrefixes.length > 0) {
    // Refuse to save prefixes that can never match the absolute tab URL: the
    // user would otherwise believe the page is excluded while it keeps being
    // sent.
    if (exclusionWarning) {
      exclusionWarning.textContent =
        `Not saved — these URL-prefix lines are not full URLs: ` +
        `${invalidPrefixes.join(', ')}. Include the scheme, like ` +
        `https://example.com/private/ or chrome://newtab/.`
      exclusionWarning.hidden = false
    }
    button.textContent = 'Fix URL prefixes'
    button.classList.add('error')
    return
  }
  if (exclusionWarning) {
    exclusionWarning.textContent = ''
    exclusionWarning.hidden = true
  }

  try {
    await setCaptureExclusions({
      hostnames: validHostnames,
      urlPrefixes: validPrefixes,
    })
    await setBrowserName(selectedBrowser)
    // Mark the name as explicitly chosen so the background repair in
    // getBrowser() never overrides it.
    await setBrowserNameUserSelected(true)
    await setHostname(hostname)
    await setProfileName(profileName)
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
    const browserName = await getBrowserName()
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

    const exclusions = await getCaptureExclusions()
    const hosts =
      document.querySelector<HTMLTextAreaElement>('#excludedHostnames')
    const prefixes = document.querySelector<HTMLTextAreaElement>(
      '#excludedUrlPrefixes',
    )
    if (hosts) hosts.value = exclusions.hostnames.join('\n')
    if (prefixes) prefixes.value = exclusions.urlPrefixes.join('\n')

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

async function initializeOptions(): Promise<void> {
  const button = document.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )
  if (button) button.disabled = true

  try {
    await restoreOptions()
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
const form = document.querySelector('form')
if (form) {
  form.addEventListener('submit', (e: Event) => {
    e.preventDefault()
    saveOptions(e as SubmitEvent)
  })
}
