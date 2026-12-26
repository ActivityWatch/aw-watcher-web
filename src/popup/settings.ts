/**
 * Opens the extension settings page from the popup.
 *
 * Some Chromium-based browsers (e.g. Arc and Dia) do not reliably support
 * `runtime.openOptionsPage()`. When the API is missing or rejects, fall back to
 * opening the settings page in a new tab.
 */

export const SETTINGS_PAGE_PATH = 'src/settings/index.html'

export interface OpenSettingsApi {
  openOptionsPage?: () => Promise<void>
  getURL: (path: string) => string
  createTab: (properties: { active: boolean; url: string }) => Promise<unknown>
}

/**
 * Firefox for Android ships `runtime.openOptionsPage` but has no options UI, so
 * the call can resolve without navigating anywhere. On Android, skip the API and
 * go straight to opening the settings page in a tab. An unknown platform takes
 * the same path: assuming desktop would silently reproduce the Android failure
 * when `getPlatformInfo()` rejects.
 */
export function settingsApiForPlatform(
  os: string | undefined,
  api: OpenSettingsApi,
): OpenSettingsApi {
  if (os !== undefined && os !== 'android') return api
  return { ...api, openOptionsPage: undefined }
}

/**
 * Builds the settings click handler.
 *
 * The platform is resolved on the first call and cached, so the navigation does
 * not depend on a lookup that is still pending. Repeated calls are ignored: the
 * popup is discarded once the settings page opens, and without the latch a
 * double-click opened two tabs.
 */
export function createSettingsOpener(
  getPlatformOs: () => Promise<string | undefined>,
  api: OpenSettingsApi,
): () => Promise<void> {
  let platformOs: string | undefined
  let resolved = false
  let opening = false
  return async () => {
    if (opening) return
    opening = true
    try {
      if (!resolved) {
        platformOs = await getPlatformOs()
        resolved = true
      }
      await openSettingsPage(settingsApiForPlatform(platformOs, api))
    } finally {
      // Cleared so a failed open can be retried; a success closes the popup.
      opening = false
    }
  }
}

export async function openSettingsPage(api: OpenSettingsApi): Promise<void> {
  if (typeof api.openOptionsPage === 'function') {
    try {
      await api.openOptionsPage()
      return
    } catch (error) {
      console.warn('openOptionsPage failed, opening settings in a tab:', error)
    }
  }
  await api.createTab({ active: true, url: api.getURL(SETTINGS_PAGE_PATH) })
}
