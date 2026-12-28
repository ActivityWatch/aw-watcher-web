import assert from 'node:assert/strict'
import vm from 'node:vm'
import { event, flush, loadModule } from './load-module.mjs'

const { URL_CHANGED_MESSAGE } = loadModule('src/urlInTitle.ts')

// A Chromium page with the real "Show URL in window title" modules: the
// content script writing its title, and the background reading it back.
export function chromiumPage({
    url = 'https://example.com/',
    title = 'Report - example.com/',
    domainOnly = true,
    exclusions = undefined,
} = {}) {
    const attributes = new Map()
    const document = {
        title,
        head: {},
        documentElement: {
            getAttribute: (key) => attributes.get(key) ?? null,
            setAttribute: (key, value) => attributes.set(key, value),
            removeAttribute: (key) => attributes.delete(key),
        },
    }
    const location = new URL(url)
    let rejectInjection = false
    let hangInjection = false
    let lastInjection = null
    const settings = {
        urlInTitleDomainOnly: domainOnly,
        captureExclusions: exclusions,
    }
    const storageChanged = event()
    const navigation = event()
    const messages = event()
    const pageShows = event()
    const timers = new Set()
    // When set, storage reads wait until the test resolves them.
    let pendingReads = null
    const chrome = {
        runtime: {
            id: 'test-extension',
            onMessage: {
                addListener: messages.addListener,
                removeListener() {},
            },
        },
        storage: {
            local: {
                get: (key) => {
                    const value = Object.fromEntries(
                        [key].flat().map((k) => [k, settings[k]]),
                    )
                    if (!pendingReads) return Promise.resolve(value)
                    return new Promise((resolve) =>
                        pendingReads.push(() => resolve(value)),
                    )
                },
            },
            onChanged: {
                addListener: storageChanged.addListener,
                removeListener() {},
            },
        },
        scripting: {
            registerContentScripts() {},
            executeScript: async (injection) => {
                const { func, args, target } = injection
                lastInjection = injection
                assert.equal(target.tabId, 7)
                if (rejectInjection) throw Error(rejectInjection)
                // A renderer blocked by a dialog never settles the injection.
                if (hangInjection) return new Promise(() => {})
                // Serialization catches accidental closure references in injected code.
                const result = vm.runInNewContext(
                    `(${func.toString()})(...args)`,
                    {
                        location,
                        document,
                        args,
                        URL,
                    },
                )
                return [{ result }]
            },
        },
    }
    const module = loadModule(
        'src/background/urlInTitle.ts',
        {
            'webextension-polyfill': {},
            '../storage': {
                getUrlInTitle: async () => true,
                getUrlInTitleApplied: async () => false,
            },
        },
        { chrome },
    )
    const page = {
        document,
        location,
        rejectInjection: (message = 'Cannot access this page') => {
            rejectInjection = message
        },
        hangInjection: () => {
            hangInjection = true
        },
        lastInjection: () => lastInjection,
        // Heartbeats pass the tab URL they captured with the title.
        original: (snapshot = document.title, tabUrl = url) =>
            module.originalTitle(7, tabUrl, snapshot),
        // The content script reads its mode from storage before writing.
        inject: async (globals = {}) => {
            loadModule(
                'src/content/urlInTitle.ts',
                {},
                {
                    chrome,
                    document,
                    location,
                    navigation: {
                        addEventListener: (_type, listener) =>
                            navigation.addListener(listener),
                        removeEventListener() {},
                    },
                    addEventListener: (type, listener) => {
                        if (type === 'pageshow') pageShows.addListener(listener)
                    },
                    removeEventListener() {},
                    MutationObserver: class {
                        observe() {}
                        disconnect() {}
                    },
                    setInterval: (callback) => {
                        timers.add(callback)
                        return callback
                    },
                    clearInterval: (callback) => timers.delete(callback),
                    ...globals,
                },
                (context) => {
                    page.context = context
                },
            )
            await flush()
        },
        controller: () => page.context.__awUrlInTitle,
        // Models an extension reload: the injected script keeps running but
        // its runtime loses its id.
        orphan: () => {
            delete chrome.runtime.id
        },
        // The reloaded extension injects a new copy, which gets a new runtime
        // but finds the old copy's controller in the same isolated world.
        reinject: async () => {
            chrome.runtime = { ...chrome.runtime, id: 'test-extension' }
            await page.inject({ __awUrlInTitle: page.controller() })
        },
        timers,
        tick: () => [...timers].forEach((callback) => callback()),
        holdReads: () => {
            pendingReads = []
            return pendingReads
        },
        message: async (message) => {
            await messages.emit(message)
        },
        // Runs the same update as the content script's title observer.
        urlChanged: () => messages.emit({ type: URL_CHANGED_MESSAGE }),
        navigate: async (href) => {
            location.href = href
            await navigation.emit()
        },
        // The content script re-reads the enabled flag when a cached page
        // returns, because the background's disable cleanup cannot reach it.
        setEnabled: (value) => {
            settings.urlInTitle = value
        },
        // A real setting change also fires storage.onChanged in the content
        // script; setEnabled alone models only the bfcache re-read.
        notifyEnabled: async (value) => {
            settings.urlInTitle = value
            await storageChanged.emit(
                { urlInTitle: { newValue: value } },
                'local',
            )
            await flush()
        },
        pageShow: async (persisted = true) => {
            await pageShows.emit({ persisted })
            await flush()
        },
        setExclusions: async (value) => {
            settings.captureExclusions = value
            await storageChanged.emit(
                { captureExclusions: { newValue: value } },
                'local',
            )
            await flush()
        },
        setDomainOnly: async (value) => {
            settings.urlInTitleDomainOnly = value
            await storageChanged.emit(
                { urlInTitleDomainOnly: { newValue: value } },
                'local',
            )
            await flush()
        },
    }
    return page
}
