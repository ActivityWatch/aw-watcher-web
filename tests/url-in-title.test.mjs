import assert from 'node:assert/strict'
import test from 'node:test'
import { chromiumPage } from './chromium-page.mjs'
import { event, flush, loadModule } from './load-module.mjs'

test('a natural hostname suffix survives before and after content-script injection', async () => {
    const page = chromiumPage()
    const original = page.document.title
    assert.equal(await page.original(), original)
    await page.inject()
    assert.equal(page.document.title, 'Report - example.com/ - example.com/')
    assert.equal(await page.original(), original)
    // An event from just before the write still has the title we decorated.
    assert.equal(await page.original(original), original)
    // Any other title is stale and skipped.
    assert.equal(await page.original('Another title'), undefined)
})

test('page additions around an extension-written title retain their own suffix-like text', async () => {
    const page = chromiumPage()
    await page.inject()
    page.document.title = `(1) ${page.document.title} updated`
    assert.equal(await page.original(), '(1) Report - example.com/ updated')
})

test('untitled pages keep the browser URL fallback instead of being dropped as stale', async () => {
    const page = chromiumPage({
        url: 'https://example.com/notes.txt',
        title: '',
    })
    await page.inject()
    // Chromium reports the URL as the tab title when the document has no
    // <title>; that fallback must not be treated as a stale sample.
    assert.equal(
        await page.original('https://example.com/notes.txt'),
        'https://example.com/notes.txt',
    )
})

for (const { mode, domainOnly, suffix } of [
    { mode: 'domain-only', domainOnly: true, suffix: ' - example.com/' },
    {
        mode: 'full-URL',
        domainOnly: false,
        suffix: ' - https://example.com/docs?q=1',
    },
]) {
    test(`a title captured just before the page cleared it loses our suffix (${mode})`, async () => {
        const page = chromiumPage({
            url: 'https://example.com/docs?q=1',
            title: 'Old',
            domainOnly,
        })
        await page.inject()
        const snapshot = page.document.title
        assert.equal(snapshot, `Old${suffix}`)

        page.document.title = ''
        await page.urlChanged()
        assert.equal(page.document.title, '')
        assert.equal(await page.original(snapshot), 'Old')
        // So does a title from before the last write.
        assert.equal(await page.original(`A - B${suffix}`), 'A - B')
        // The browser's own fallback for the now untitled page is kept.
        assert.equal(
            await page.original('example.com/docs?q=1'),
            'example.com/docs?q=1',
        )
    })
}

test('a truncated title captured just before the page cleared it is recovered', async () => {
    const url = `https://example.com/dashboard?state=${'x'.repeat(4200)}`
    const page = chromiumPage({ url, title: 'Dashboard', domainOnly: false })
    await page.inject()
    const reported = page.document.title.slice(0, 4096)
    page.document.title = 'New'
    await page.urlChanged()
    const newer = page.document.title.slice(0, 4096)
    page.document.title = ''
    await page.urlChanged()
    assert.equal(await page.original(newer, url), 'New')
    assert.equal(await page.original(reported, url), 'Dashboard')
})

test('a long page title with no separator is recovered from the marker when cleared', async () => {
    const own = 'x'.repeat(4200)
    const page = chromiumPage({ title: own })
    await page.inject()
    assert.ok(page.document.title.length > 4096)
    const reported = page.document.title.slice(0, 4096)
    page.document.title = ''
    await page.urlChanged()
    assert.equal(await page.original(reported), own)
})

test('a URL fallback that looks like our suffix is always recorded', async () => {
    const url = 'https://www.example.com/a%20-%20www.example.com/'
    const fallback = 'example.com/a - www.example.com/'
    const untitled = chromiumPage({ url, title: '' })
    await untitled.inject()
    assert.equal(await untitled.original(fallback, url), fallback)

    // Once we have written to the page, the ending may be ours.
    const cleared = chromiumPage({ url, title: 'Old' })
    await cleared.inject()
    cleared.document.title = ''
    await cleared.urlChanged()
    assert.equal(await cleared.original(fallback, url), 'example.com/a')
})

test('a page that blanks its title and puts it back gets one suffix', async () => {
    const page = chromiumPage({ title: 'Chat' })
    await page.inject()
    const saved = page.document.title
    page.document.title = ''
    await page.urlChanged()
    page.document.title = saved
    await page.urlChanged()
    assert.equal(page.document.title, 'Chat - example.com/')
    assert.equal(await page.original(), 'Chat')
})

test('a page that restores a saved title gets the URL once', async () => {
    const page = chromiumPage({ title: 'Chat', domainOnly: false })
    await page.inject()
    const decorated = page.document.title
    // A blinking "New message" title saves the title and puts it back.
    for (let i = 0; i < 3; i++) {
        const saved = page.document.title
        page.document.title = 'New message'
        await page.urlChanged()
        page.document.title = saved
        await page.urlChanged()
    }
    assert.equal(page.document.title, decorated)
    assert.equal(await page.original(), 'Chat')
})

test('page text that contains an older written title is kept', async () => {
    const page = chromiumPage({ title: 'a' })
    await page.inject()
    page.document.title = 'New message'
    await page.urlChanged()
    page.document.title = 'Data - example.com/ report'
    await page.urlChanged()
    assert.equal(await page.original(), 'Data - example.com/ report')
})

test('cleanup takes the URL off once', async () => {
    const page = chromiumPage({ title: 'Report - example.com/' })
    await page.inject()
    const saved = page.document.title
    page.document.title = 'Report'
    await page.urlChanged()
    page.document.title = saved
    await page.urlChanged()
    await page.setExclusions({ hostnames: ['example.com'], urlPrefixes: [] })
    // The observer runs again after our own write.
    await page.urlChanged()
    assert.equal(page.document.title, 'Report - example.com/')
})

test('a restored title loses the whole URL it was saved with', async () => {
    const page = chromiumPage({
        url: 'https://example.com/ab',
        title: 'Chat',
        domainOnly: false,
    })
    await page.inject()
    const saved = page.document.title
    // The new address is a prefix of the old one.
    page.document.title = 'Chat'
    await page.navigate('https://example.com/a')
    assert.equal(page.document.title, 'Chat - https://example.com/a')
    page.document.title = saved
    await page.urlChanged()
    assert.equal(page.document.title, 'Chat - https://example.com/a')
    // With a prefix it is not one of our titles, but it must stay whole.
    page.document.title = `(1) ${saved}`
    await page.urlChanged()
    assert.equal(page.document.title, `(1) ${saved} - https://example.com/a`)
    page.document.title = saved
    await page.urlChanged()
    // Captured before the content script rewrote it: dropped, not cut short.
    assert.equal(await page.original(saved, 'https://example.com/a'), undefined)
    assert.equal(
        await page.original(page.document.title, 'https://example.com/a'),
        'Chat',
    )
})

test('a failed injection strips a recognised suffix instead of recording it', async () => {
    const page = chromiumPage()
    page.rejectInjection()
    // Without the DOM marker a natural suffix-like ending cannot be told
    // from one we wrote, so the recognised suffix is stripped (#341).
    assert.equal(await page.original(), 'Report')
})

test('an injection that never settles strips the known suffix instead of recording the URL', async () => {
    const page = chromiumPage()
    page.hangInjection()
    // Captures are serialized in the heartbeat queue, so an unbounded wait
    // would stall every later heartbeat. The reported title still carries our
    // suffix, which must not be recorded as-is.
    assert.equal(await page.original(), 'Report')
})

test('a hung injection strips the full URL in full-URL mode', async () => {
    const page = chromiumPage({
        url: 'https://example.com/docs?q=1',
        title: 'Docs',
        domainOnly: false,
    })
    await page.inject()
    assert.equal(page.document.title, 'Docs - https://example.com/docs?q=1')
    page.hangInjection()
    assert.equal(await page.original(), 'Docs')
})

test('a credential-bearing URL never reaches the title', async () => {
    const page = chromiumPage({
        url: 'https://user:secret@intranet.example/docs',
        title: 'Docs',
        domainOnly: false,
    })
    await page.inject()
    // The URL's userinfo must not reach document.title (and from there the OS
    // window title and browser history).
    assert.equal(page.document.title, 'Docs - https://intranet.example/docs')
    assert.ok(!page.document.title.includes('secret'))
    // The recorded page title is the page's own, not the decorated one.
    assert.equal(await page.original(), 'Docs')
})

test('the title read is injected immediately, not at document_idle', async () => {
    const page = chromiumPage()
    await page.original()
    assert.equal(page.lastInjection().injectImmediately, true)
})

test('a live content script drops its suffix when the option is turned off', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    assert.equal(page.document.title, 'Report - example.com/')

    // The background's injection-based cleanup can miss a document; the
    // setting change must stop the script on its own.
    await page.notifyEnabled(false)
    assert.equal(page.document.title, 'Report')
    await page.navigate('https://example.com/other')
    assert.equal(page.document.title, 'Report')
})

test('a response from a navigated document recovers the old event title', async () => {
    const page = chromiumPage()
    await page.inject()
    page.location.href = 'https://example.com/new-document'
    // The new document's title must not rewrite the old event, but the
    // snapshot's recognisable suffix is stripped so the visit is not lost.
    assert.equal(await page.original(), 'Report - example.com/')
})

test('a replaced title marker makes the previous snapshot stale', async () => {
    const page = chromiumPage()
    page.inject()
    const oldTitle = page.document.title
    page.document.title = 'New title - example.com/'
    page.document.documentElement.setAttribute(
        'data-aw-watcher-web-title',
        JSON.stringify({
            title: page.document.title,
            suffix: ' - example.com/',
        }),
    )
    assert.equal(await page.original(oldTitle), undefined)
    assert.equal(await page.original(), 'New title')
})

test('loopback ports are removed only when the document marker confirms the write', async () => {
    const page = chromiumPage({
        url: 'http://localhost:3000/',
        title: 'Project - localhost:3000/',
    })
    assert.equal(await page.original(), 'Project - localhost:3000/')
    await page.inject()
    assert.equal(await page.original(), 'Project - localhost:3000/')
})

async function firefox({
    enabled = false,
    domainOnly = true,
    owned = {},
    windowTitle = 'Other extension - Page',
    windows = [{ id: 1, type: 'normal' }],
} = {}) {
    const updates = []
    const updatesByWindow = {}
    const titles = Object.fromEntries(windows.map((w) => [w.id, windowTitle]))
    let onSettingChanged
    let persisted = structuredClone(owned)
    let exclusions = { hostnames: [], urlPrefixes: [] }
    let onExclusionsChanged
    const browser = {
        windows: {
            getAll: async (query = {}) =>
                windows
                    .filter(
                        (w) =>
                            !query.windowTypes ||
                            query.windowTypes.includes(w.type),
                    )
                    .map((w) => ({ id: w.id, type: w.type })),
            get: async (id) => ({ id, title: titles[id] }),
            update: async (id, update) => {
                updates.push(update.titlePreface)
                ;(updatesByWindow[id] ??= []).push(update.titlePreface)
                titles[id] = `${update.titlePreface}Page`
            },
            onRemoved: event(),
        },
        tabs: {
            query: async () => [
                { active: true, url: 'https://example.com/', incognito: false },
            ],
            onActivated: event(),
            onRemoved: event(),
            onUpdated: event(),
        },
    }
    const module = loadModule(
        'src/background/urlInTitle.ts',
        {
            'webextension-polyfill': browser,
            '../storage': {
                getUrlInTitle: async () => enabled,
                getUrlInTitleDomainOnly: async () => domainOnly,
                watchUrlInTitle: (listener) => {
                    onSettingChanged = listener
                },
                watchUrlInTitleDomainOnly: () => {},
                getCaptureExclusions: async () => exclusions,
                watchCaptureExclusions: (listener) => {
                    onExclusionsChanged = listener
                },
                getFirefoxTitlePrefaces: async () => structuredClone(persisted),
                setFirefoxTitlePrefaces: async (value) => {
                    persisted = structuredClone(value)
                },
            },
        },
        { __env: { VITE_TARGET_BROWSER: 'firefox' } },
    )
    module.setupUrlInTitle()
    await flush()
    return {
        updates,
        updatesByWindow,
        browser,
        owned: () => persisted,
        changeTitle: (title) => {
            windowTitle = title
            titles[1] = title
        },
        toggle: async (value) => {
            onSettingChanged(value)
            await flush()
        },
        setExclusions: async (value) => {
            exclusions = value
            onExclusionsChanged()
            await flush()
        },
    }
}

test('Firefox with the feature disabled leaves other window prefixes alone', async () => {
    const state = await firefox()
    assert.deepEqual(state.updates, [])
})

test('Firefox removes its own prefix when disabled, including after a reload', async () => {
    const state = await firefox({ enabled: true })
    assert.deepEqual(state.updates, ['example.com/ - '])
    assert.equal(state.owned()[1], 'example.com/ - ')
    await state.toggle(false)
    assert.deepEqual(state.updates, ['example.com/ - ', ''])
    assert.deepEqual(state.owned(), {})
    const reloaded = await firefox({
        owned: { 1: 'example.com/ - ' },
        windowTitle: 'example.com/ - Page',
    })
    assert.deepEqual(reloaded.updates, [''])
    assert.deepEqual(reloaded.owned(), {})
})

test('Firefox takes the URL out of the window title when a rule excludes the page', async () => {
    const state = await firefox({ enabled: true })
    await state.setExclusions({ hostnames: ['example.com'], urlPrefixes: [] })
    assert.deepEqual(state.updates, ['example.com/ - ', ''])
    await state.setExclusions({ hostnames: [], urlPrefixes: [] })
    assert.deepEqual(state.updates, ['example.com/ - ', '', 'example.com/ - '])
})

test('an excluded page never gets its URL in the title', async () => {
    const page = chromiumPage({
        title: 'Private',
        domainOnly: false,
        exclusions: { hostnames: ['example.com'], urlPrefixes: [] },
    })
    await page.inject()
    assert.equal(page.document.title, 'Private')
})

test('in-page navigation into an excluded address takes the URL out again', async () => {
    const page = chromiumPage({
        title: 'App',
        domainOnly: false,
        exclusions: {
            hostnames: [],
            urlPrefixes: ['https://example.com/private/'],
        },
    })
    await page.inject()
    assert.equal(page.document.title, 'App - https://example.com/')
    await page.navigate('https://example.com/private/1')
    assert.equal(page.document.title, 'App')
    await page.navigate('https://example.com/open')
    assert.equal(page.document.title, 'App - https://example.com/open')
})

test('a rule added while a page is open takes its URL out of the title', async () => {
    const page = chromiumPage({ title: 'App' })
    await page.inject()
    assert.equal(page.document.title, 'App - example.com/')
    await page.setExclusions({ hostnames: ['example.com'], urlPrefixes: [] })
    assert.equal(page.document.title, 'App')
})

test('Firefox cleanup preserves a replacement prefix from another extension', async () => {
    const state = await firefox({ enabled: true })
    state.changeTitle('Other extension - Page')
    await state.toggle(false)
    assert.deepEqual(state.updates, ['example.com/ - '])
    assert.deepEqual(state.owned(), {})
})

test('Firefox forgets ownership of closed windows', async () => {
    const state = await firefox({ enabled: true })
    await state.browser.windows.onRemoved.emit(1)
    await flush()
    assert.deepEqual(state.owned(), {})
})

test('full-URL mode appends the whole URL and recovers the page title', async () => {
    const page = chromiumPage({
        url: 'https://example.com/docs?q=1#intro',
        title: 'Docs',
        domainOnly: false,
    })
    await page.inject()
    assert.equal(
        page.document.title,
        'Docs - https://example.com/docs?q=1#intro',
    )
    assert.equal(await page.original(), 'Docs')
})

test('a truncated tab title still recovers the page title in full-URL mode', async () => {
    // Chromium reports at most 4096 title chars. A long URL pushes the written
    // marker past that cut, so the reported title is a prefix of document.title
    // and neither the marker match nor the equality fallback applies.
    const longUrl = `https://example.com/dashboard?state=${'x'.repeat(4200)}`
    const page = chromiumPage({
        url: longUrl,
        title: 'Dashboard',
        domainOnly: false,
    })
    await page.inject()
    assert.ok(page.document.title.length > 4096)
    const reported = page.document.title.slice(0, 4096)
    assert.equal(await page.original(reported, longUrl), 'Dashboard')
})

test('a short reported title is not treated as a truncation', async () => {
    const page = chromiumPage({ domainOnly: false })
    await page.inject()
    // A genuine race where the reported title is an unrelated prefix must
    // still be dropped as stale, not rewritten from the document title.
    assert.equal(await page.original('Report', page.location.href), undefined)
})

test('full-URL mode follows in-page navigation without a title change', async () => {
    const page = chromiumPage({ title: 'App', domainOnly: false })
    await page.inject()
    assert.equal(page.document.title, 'App - https://example.com/')
    await page.navigate('https://example.com/settings')
    assert.equal(page.document.title, 'App - https://example.com/settings')
    assert.equal(
        await page.original(page.document.title, page.location.href),
        'App',
    )
})

test('switching to domain only rewrites the suffix in place', async () => {
    const page = chromiumPage({
        url: 'https://example.com/a/b',
        title: 'Page',
        domainOnly: false,
    })
    await page.inject()
    assert.equal(page.document.title, 'Page - https://example.com/a/b')
    await page.setDomainOnly(true)
    assert.equal(page.document.title, 'Page - example.com/')
    await page.setDomainOnly(false)
    assert.equal(page.document.title, 'Page - https://example.com/a/b')
    assert.equal(await page.original(), 'Page')
})

test('Firefox disable cleanup includes popup windows', async () => {
    const state = await firefox({
        owned: {
            1: 'example.com/ - ',
            2: 'example.com/ - ',
        },
        windowTitle: 'example.com/ - Page',
        windows: [
            { id: 1, type: 'normal' },
            { id: 2, type: 'popup' },
        ],
    })
    assert.deepEqual(state.updatesByWindow[1], [''])
    assert.deepEqual(state.updatesByWindow[2], [''])
    assert.deepEqual(state.owned(), {})
})

test('Firefox prepends the full URL unless domain only is set', async () => {
    const state = await firefox({ enabled: true, domainOnly: false })
    assert.deepEqual(state.updates, ['https://example.com/ - '])
    assert.equal(state.owned()[1], 'https://example.com/ - ')
})

test('a title captured before a pushState rewrite is dropped, not recorded with the URL', async () => {
    const page = chromiumPage({ title: 'App', domainOnly: false })
    await page.inject()
    const stale = page.document.title
    await page.navigate('https://example.com/next')
    assert.notEqual(page.document.title, stale)
    // The heartbeat snapshot has the old suffix but the tab's new URL.
    assert.equal(await page.original(stale, page.location.href), undefined)
    // The title update that follows the rewrite resolves normally.
    assert.equal(
        await page.original(page.document.title, page.location.href),
        'App',
    )
})

test('a storage read that finishes after stop() does not write the URL back', async () => {
    const page = chromiumPage({ title: 'Page', domainOnly: false })
    const reads = page.holdReads()
    await page.inject()
    assert.equal(page.document.title, 'Page')
    page.controller().stop()
    reads.forEach((resolve) => resolve())
    await flush()
    assert.equal(page.document.title, 'Page')
})

test('only the newest mode read applies when reads overlap', async () => {
    const page = chromiumPage({ title: 'Page', domainOnly: false })
    await page.inject()
    const reads = page.holdReads()
    await page.setDomainOnly(true)
    await page.setDomainOnly(false)
    // The newer read (full URL) finishes first, then the older one.
    reads[1]()
    await flush()
    reads[0]()
    await flush()
    assert.equal(page.document.title, 'Page - https://example.com/')
})

test('a relayed URL change updates the title without any DOM event', async () => {
    const page = chromiumPage({ title: 'App', domainOnly: false })
    await page.inject()
    // pushState/replaceState without the Navigation API fires nothing.
    page.location.href = 'https://example.com/replaced'
    assert.equal(page.document.title, 'App - https://example.com/')
    await page.message({ type: 'aw-watcher-web:url-in-title:url-changed' })
    assert.equal(page.document.title, 'App - https://example.com/replaced')
})

async function chromiumBackground({ enabled }) {
    const sentMessages = []
    const onUpdated = event()
    let onEnabledChanged
    const browser = {
        tabs: {
            onUpdated,
            query: async () => [],
            sendMessage: async (tabId, message) => {
                sentMessages.push({ tabId, message })
            },
        },
    }
    const chrome = {
        scripting: {
            registerContentScripts: async () => {},
            unregisterContentScripts: async () => {},
            getRegisteredContentScripts: async () => [],
            executeScript: async () => [],
        },
    }
    const module = loadModule(
        'src/background/urlInTitle.ts',
        {
            'webextension-polyfill': browser,
            '../storage': {
                getUrlInTitle: async () => enabled,
                getUrlInTitleDomainOnly: async () => false,
                getUrlInTitleApplied: async () => false,
                setUrlInTitleApplied: async () => {},
                watchUrlInTitle: (listener) => {
                    onEnabledChanged = listener
                },
                watchUrlInTitleDomainOnly: () => {},
            },
        },
        { chrome },
    )
    module.setupUrlInTitle()
    await flush()
    return {
        sentMessages,
        update: (tabId, changeInfo) => onUpdated.emit(tabId, changeInfo, {}),
        toggle: async (value) => {
            onEnabledChanged(value)
            await flush()
        },
    }
}

test('the background relays browser URL changes to the tab while enabled', async () => {
    const background = await chromiumBackground({ enabled: true })
    await background.update(5, { url: 'https://example.com/replaced' })
    await background.update(5, { title: 'Only the title changed' })
    // Messages are built inside the module's own context, so compare values.
    assert.deepEqual(JSON.parse(JSON.stringify(background.sentMessages)), [
        {
            tabId: 5,
            message: { type: 'aw-watcher-web:url-in-title:url-changed' },
        },
    ])
    await background.toggle(false)
    await background.update(5, { url: 'https://example.com/later' })
    assert.equal(background.sentMessages.length, 1)
})

test('a page restored from the back/forward cache drops its suffix when the option is off', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    assert.equal(page.document.title, 'Report - example.com/')

    // The background's disable cleanup cannot reach a cached document, so the
    // content script has to notice on its own when the page comes back.
    page.setEnabled(false)
    await page.pageShow()
    assert.equal(page.document.title, 'Report')

    // And it must stay stopped: a later URL change must not re-add the suffix.
    await page.navigate('https://example.com/other')
    assert.equal(page.document.title, 'Report')
})

test('a page restored from the back/forward cache drops its suffix after an extension reload', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    assert.equal(page.document.title, 'Report - example.com/')

    // Reloading the extension orphans the injected script: chrome.storage now
    // throws and no background cleanup can reach this document, so the bfcache
    // path has to undo the write from the DOM marker.
    page.orphan()
    await page.pageShow()
    assert.equal(page.document.title, 'Report')
})

test('a page restored from the back/forward cache keeps its suffix while the option is on', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    assert.equal(page.document.title, 'Report - example.com/')

    page.setEnabled(true)
    await page.pageShow()
    assert.equal(page.document.title, 'Report - example.com/')
})

test('an idle page drops its suffix after the extension is disabled or removed', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    page.tick()
    assert.equal(page.document.title, 'Report - example.com/')

    page.orphan()
    page.tick()
    assert.equal(page.document.title, 'Report')
    assert.equal(
        page.document.documentElement.getAttribute('data-aw-watcher-web-title'),
        null,
    )
    assert.equal(page.timers.size, 0)
})

test('in-page navigation after the extension is gone drops the suffix', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: false })
    await page.inject()
    page.orphan()
    await page.navigate('https://example.com/other')
    assert.equal(page.document.title, 'Report')
})

test('the copy from before an extension reload does not undo the new one', async () => {
    const page = chromiumPage({ title: 'Report', domainOnly: true })
    await page.inject()
    page.orphan()
    await page.reinject()
    assert.equal(page.document.title, 'Report - example.com/')

    page.tick()
    assert.equal(page.document.title, 'Report - example.com/')
    assert.equal(page.timers.size, 1)
})

test('#341: a page left while its heartbeat is queued keeps its own title', async () => {
    const page = chromiumPage({
        url: 'https://one.test/',
        title: 'One',
        domainOnly: false,
    })
    await page.inject()
    assert.equal(page.document.title, 'One - https://one.test/')
    page.location.href = 'https://two.test/'
    assert.equal(
        await page.original('One - https://one.test/', 'https://one.test/'),
        'One',
    )
})

test('#341: a tab closed while queued is recorded without the added URL', async () => {
    const page = chromiumPage({
        url: 'https://one.test/',
        title: 'One',
        domainOnly: false,
    })
    await page.inject()
    page.rejectInjection('No tab with id: 7')
    assert.equal(
        await page.original('One - https://one.test/', 'https://one.test/'),
        'One',
    )
})

test('#341: a credential-bearing tab URL still reads the marked title', async () => {
    const page = chromiumPage({
        url: 'http://site.test/a',
        title: 'Page',
        domainOnly: false,
    })
    await page.inject()
    assert.equal(page.document.title, 'Page - http://site.test/a')
    assert.equal(
        await page.original(
            'Page - http://site.test/a',
            'http://user:pw@site.test/a',
        ),
        'Page',
    )
})

test('#341: a 4096-char truncated full-URL title still strips the suffix after navigation', async () => {
    const longUrl = `https://one.test/${'a'.repeat(4100)}`
    const page = chromiumPage({
        url: longUrl,
        title: 'One',
        domainOnly: false,
    })
    await page.inject()
    page.location.href = 'https://two.test/'
    const truncated = `One - ${longUrl}`.slice(0, 4096)
    assert.equal(truncated.length, 4096)
    assert.equal(await page.original(truncated, longUrl), 'One')
})

test('#341: a mismatched SPA navigation snapshot with an unrecognised suffix is rejected', async () => {
    const page = chromiumPage({
        url: 'https://one.test/secret?token=abc',
        title: 'One',
        domainOnly: false,
    })
    await page.inject()
    page.location.href = 'https://two.test/'
    assert.equal(
        await page.original(
            'One - https://one.test/secret?token=abc',
            'https://one.test/next',
        ),
        undefined,
    )
})

test('#341: a navigated-away snapshot with no recognised suffix is rejected', async () => {
    const page = chromiumPage({
        url: 'https://one.test/page',
        title: 'Plain Title',
        domainOnly: false,
    })
    page.location.href = 'https://two.test/'
    assert.equal(
        await page.original('Plain Title', 'https://one.test/page'),
        undefined,
    )
})
