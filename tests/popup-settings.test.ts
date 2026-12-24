import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  openSettingsPage,
  settingsApiForPlatform,
  SETTINGS_PAGE_PATH,
} from '../src/popup/settings.ts'

const getURL = (path: string) => `chrome-extension://id/${path}`

describe('openSettingsPage', () => {
  it('uses openOptionsPage when it succeeds', async () => {
    const tabs: unknown[] = []
    let calls = 0
    await openSettingsPage({
      openOptionsPage: async () => {
        calls += 1
      },
      getURL,
      createTab: async (properties) => tabs.push(properties),
    })
    assert.equal(calls, 1)
    assert.deepEqual(tabs, [])
  })

  it('opens the settings page in a tab when openOptionsPage rejects', async () => {
    const tabs: unknown[] = []
    const originalWarn = console.warn
    console.warn = () => {}
    try {
      await openSettingsPage({
        openOptionsPage: async () => {
          throw new Error('Could not create an options page.')
        },
        getURL,
        createTab: async (properties) => tabs.push(properties),
      })
    } finally {
      console.warn = originalWarn
    }
    assert.deepEqual(tabs, [{ active: true, url: getURL(SETTINGS_PAGE_PATH) }])
  })

  it('opens the settings page in a tab when openOptionsPage is unavailable', async () => {
    const tabs: unknown[] = []
    await openSettingsPage({
      getURL,
      createTab: async (properties) => tabs.push(properties),
    })
    assert.deepEqual(tabs, [{ active: true, url: getURL(SETTINGS_PAGE_PATH) }])
  })

  it('opens a tab on Android, where openOptionsPage resolves without navigating', async () => {
    // Firefox for Android reports `runtime.openOptionsPage` (MDN compat: since
    // 57) but has no options UI, so the call can resolve and do nothing.
    const tabs: unknown[] = []
    let calls = 0
    const api = {
      openOptionsPage: async () => {
        calls += 1
      },
      getURL,
      createTab: async (properties: unknown) => tabs.push(properties),
    }
    await openSettingsPage(settingsApiForPlatform('android', api))
    assert.equal(calls, 0)
    assert.deepEqual(tabs, [{ active: true, url: getURL(SETTINGS_PAGE_PATH) }])
  })

  it('opens a tab when the platform is unknown', async () => {
    const tabs: unknown[] = []
    let calls = 0
    const api = {
      openOptionsPage: async () => {
        calls += 1
      },
      getURL,
      createTab: async (properties: unknown) => tabs.push(properties),
    }
    await openSettingsPage(settingsApiForPlatform(undefined, api))
    assert.equal(calls, 0)
    assert.deepEqual(tabs, [{ active: true, url: getURL(SETTINGS_PAGE_PATH) }])
  })

  it('keeps the options page API on desktop platforms', async () => {
    const tabs: unknown[] = []
    let calls = 0
    const api = {
      openOptionsPage: async () => {
        calls += 1
      },
      getURL,
      createTab: async (properties: unknown) => tabs.push(properties),
    }
    await openSettingsPage(settingsApiForPlatform('linux', api))
    assert.equal(calls, 1)
    assert.deepEqual(tabs, [])
  })

  it('matches the options_ui page declared in the manifest', async () => {
    const { readFile } = await import('node:fs/promises')
    const manifest = JSON.parse(
      await readFile(new URL('../src/manifest.json', import.meta.url), 'utf8'),
    )
    assert.equal(manifest.options_ui.page, SETTINGS_PAGE_PATH)
  })
})
