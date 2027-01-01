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
  getReferrerEnabled,
  setReferrerEnabled,
  getStripUrlPath,
  setStripUrlPath,
  getServerPort,
  setServerPort,
  getUrlInTitle,
  setUrlInTitle,
  getUrlInTitleDomainOnly,
  setUrlInTitleDomainOnly,
  getShowDomainTime,
  setShowDomainTime,
  forgetSharedBucketSightings,
} from '../storage'
import { parseServerPort, serverBaseUrl } from '../background/serverUrl'
import config from '../config'
import {
  detectBrowser,
  getBrowser,
  getReferrerPermissions,
} from '../background/helpers'
import {
  parseExclusionLines,
  parseHostnameRule,
  parseUrlPrefix,
} from '../capture-exclusions'

let optionsReady = false

// Optional on Chrome, because an update that requires it turns the installed
// extension off. Having the permission is the setting: nothing else is stored,
// and the button grants or removes it at once, never through Save.
// webextension-polyfill's types don't know the permission.
const TAB_GROUPS_PERMISSION = {
  permissions: ['tabGroups'],
} as unknown as browser.Permissions.Permissions

const canAskForTabGroups = config.targetBrowser === 'chrome'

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

  const hostname = hostnameInput.value.trim()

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

  const referrerInput =
    document.querySelector<HTMLInputElement>('#referrerEnabled')
  const referrerEnabled = referrerInput?.checked ?? false
  const stripUrlPathInput =
    document.querySelector<HTMLInputElement>('#stripUrlPath')
  const stripUrlPath = stripUrlPathInput?.checked ?? false
  const urlInTitle =
    document.querySelector<HTMLInputElement>('#urlInTitle')?.checked ?? false
  const urlInTitleDomainOnly =
    document.querySelector<HTMLInputElement>('#urlInTitleDomainOnly')
      ?.checked ?? false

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
    // Blank until ActivityWatch has answered once. The next start asks again,
    // so never store an empty name.
    if (hostname) await setHostname(hostname)
    else await browser.storage.local.remove('hostname')
    await setProfileName(profileName)
    await setReferrerEnabled(referrerEnabled)
    if (!referrerEnabled) {
      // Drop the optional permission again so the extension keeps only what
      // it uses. Ignore failures: the setting alone already disables it.
      await browser.permissions
        ?.remove(getReferrerPermissions())
        .catch((error) =>
          console.debug('Could not remove referrer permission:', error),
        )
    }
    await setStripUrlPath(stripUrlPath)
    // Drop the last heartbeat and the shared-bucket warning only when the effective destination changes,
    // not when switching between blank and an explicit default port.
    if (
      serverBaseUrl(serverPort, config.isDevelopment) !==
      serverBaseUrl(await getServerPort(), config.isDevelopment)
    ) {
      await browser.storage.local.remove('heartbeatData')
      await forgetSharedBucketSightings()
    }
    if (serverPort !== undefined) {
      await setServerPort(serverPort)
    } else {
      await browser.storage.local.remove('serverPort')
    }
    await setShowDomainTime(
      document.querySelector<HTMLInputElement>('#showDomainTime')?.checked ??
        false,
    )
    if (apiKey) {
      await setApiKey(apiKey)
    } else {
      await browser.storage.local.remove('apiKey')
    }
    await setUrlInTitleDomainOnly(urlInTitleDomainOnly)
    await setUrlInTitle(urlInTitle)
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
    // The browser checks hidden fields too, and refuses the form without a
    // message when one is invalid. It skips disabled fields.
    customInput.disabled = !isOther
  }
}

// permissions.request() must run inside the user gesture, so ask as soon as
// the checkbox is ticked instead of when the form is saved.
function requestOnTick(
  e: Event,
  permissions: browser.Permissions.Permissions,
): void {
  const input = e.target as HTMLInputElement
  if (!input.checked) return
  browser.permissions
    .request(permissions)
    .then((granted) => {
      if (!granted) input.checked = false
    })
    .catch((error) => {
      console.error('Failed to request permission:', permissions, error)
      input.checked = false
    })
}

async function renderTabGroupsToggle(): Promise<void> {
  const toggle = document.querySelector<HTMLButtonElement>('#tabGroupsToggle')
  if (!toggle || !canAskForTabGroups) return
  const granted = await browser.permissions.contains(TAB_GROUPS_PERMISSION)
  toggle.textContent = granted
    ? 'Stop recording tab groups'
    : 'Record tab groups'
  toggle.dataset.granted = String(granted)
}

// permissions.request() must be the first call in the click handler, so the
// state is read from the button instead of awaited from the browser.
async function toggleTabGroups(): Promise<void> {
  const toggle = document.querySelector<HTMLButtonElement>('#tabGroupsToggle')
  const granted = toggle?.dataset.granted === 'true'
  try {
    if (granted) await browser.permissions.remove(TAB_GROUPS_PERMISSION)
    else await browser.permissions.request(TAB_GROUPS_PERMISSION)
  } catch (error) {
    console.error('Failed to change the tab groups permission:', error)
  }
  await renderTabGroupsToggle()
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
        customInput.value = browserName
      } else {
        browserSelect.value = browserName
      }
      toggleCustomBrowserInput()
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

    const referrerInput =
      document.querySelector<HTMLInputElement>('#referrerEnabled')
    if (referrerInput) {
      // Show the feature as enabled only while it can actually run; the
      // permission may have been revoked from the browser's add-on settings.
      referrerInput.checked =
        (await getReferrerEnabled()) &&
        (await browser.permissions.contains(getReferrerPermissions()))
    }

    await renderTabGroupsToggle()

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
    const showDomainTime =
      document.querySelector<HTMLInputElement>('#showDomainTime')
    if (showDomainTime) showDomainTime.checked = await getShowDomainTime()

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

    const urlInTitleInput =
      document.querySelector<HTMLInputElement>('#urlInTitle')
    if (urlInTitleInput) {
      urlInTitleInput.checked = await getUrlInTitle()
    }
    const domainOnlyInput = document.querySelector<HTMLInputElement>(
      '#urlInTitleDomainOnly',
    )
    if (domainOnlyInput) {
      domainOnlyInput.checked = await getUrlInTitleDomainOnly()
    }
    toggleDomainOnlyInput()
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

// Domain only applies only while the URL is shown.
function toggleDomainOnlyInput(): void {
  const urlInTitleInput =
    document.querySelector<HTMLInputElement>('#urlInTitle')
  const domainOnlyInput = document.querySelector<HTMLInputElement>(
    '#urlInTitleDomainOnly',
  )
  if (urlInTitleInput && domainOnlyInput) {
    domainOnlyInput.disabled = !urlInTitleInput.checked
  }
}

function hideUnsupportedOptions(): void {
  if (!canAskForTabGroups) {
    const option = document.querySelector<HTMLElement>('#tabGroupsOption')
    if (option) option.hidden = true
  }
  // Firefox servers may refuse queries from the popup's origin, and Safari's
  // window names are not matched, so the popup would never show a line.
  if (config.targetBrowser === 'firefox' || config.targetBrowser === 'safari') {
    const option = document.querySelector<HTMLElement>('#domainTimeOption')
    if (option) option.hidden = true
  }
  // On macOS the window watcher already reads Safari's URL via Apple Events.
  if (config.targetBrowser !== 'safari') return
  document
    .querySelectorAll<HTMLElement>('.url-in-title-option')
    .forEach((option) => (option.style.display = 'none'))
}

document.addEventListener('DOMContentLoaded', () => {
  hideUnsupportedOptions()
  void initializeOptions()
  toggleCustomBrowserInput()
})

document
  .querySelector('#browser')
  ?.addEventListener('change', toggleCustomBrowserInput)
document
  .querySelector('#referrerEnabled')
  ?.addEventListener('change', (e) =>
    requestOnTick(e, getReferrerPermissions()),
  )
document
  .querySelector('#tabGroupsToggle')
  ?.addEventListener('click', () => void toggleTabGroups())
// A rejected port sets a custom validity error; clear it on edit, or the
// browser keeps blocking submit before saveOptions can run again.
document
  .querySelector<HTMLInputElement>('#serverPort')
  ?.addEventListener('input', (e) =>
    (e.target as HTMLInputElement).setCustomValidity(''),
  )
document
  .querySelector('#urlInTitle')
  ?.addEventListener('change', toggleDomainOnlyInput)
const form = document.querySelector('form')
if (form) {
  form.addEventListener('submit', (e: Event) => {
    e.preventDefault()
    saveOptions(e as SubmitEvent)
  })
}
