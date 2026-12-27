// Regression tests for optional Chromium tab-group metadata (tab_group and
// tab_group_color). Production sources under src/background are transpiled with
// TypeScript into a temporary directory and run unmodified; only the browser,
// storage, client, config and aw-client modules are replaced with in-memory stubs.
//
// Run with: node --test tests/tab-groups.test.mjs
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { chromiumPage } from './chromium-page.mjs'

const SRC_DIR = fileURLToPath(new URL('../src/background/', import.meta.url))
const require = createRequire(import.meta.url)

const STUB_BROWSER = `
export const state = { tabs: [], activeTabId: undefined }
const browser = {
  tabs: {
    get: async (id) => {
      const tab = state.tabs.find((t) => t.id === id)
      if (!tab) throw new Error('No tab with id ' + id)
      return tab
    },
    query: async (query = {}) =>
      query.active
        ? state.tabs.filter((t) => t.id === state.activeTabId)
        : [...state.tabs],
  },
  runtime: { getURL: (path) => path },
  notifications: { create: () => {} },
}
export default browser
`

const STUB_STORAGE = `
export const state = {
  enabled: true,
  profile: undefined,
  stripUrlPath: false,
  heartbeatData: undefined,
  browserName: 'chrome',
  browserNameUserSelected: false,
}
export const getEnabled = async () => state.enabled
export const getProfileName = async () => state.profile
export const getReferrerEnabled = async () => false
export const getStripUrlPath = async () => state.stripUrlPath
export const getHeartbeatData = async () => state.heartbeatData
export const setHeartbeatData = async (data) => {
  state.heartbeatData = data
}
export const getBrowserName = async () => state.browserName
export const getBrowserNameUserSelected = async () => state.browserNameUserSelected
export const setBrowserName = async (name) => {
  state.browserName = name
}
export const getCaptureExclusions = async () => ({ hostnames: [], urlPrefixes: [] })
`

const STUB_CLIENT = `
export const sent = []
export const getBucketId = async () => 'bucket'
export const sendHeartbeat = async (client, bucketId, timestamp, data, pulsetime) => {
  sent.push({ timestamp, data: structuredClone(data), pulsetime })
}
`

const STUB_CONFIG = `
export default { heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 } }
`

const STUB_AW_CLIENT = `
export class FetchError extends Error {}
`

// Production import specifier -> specifier to use in the transpiled fixture.
const MODULE_MAP = {
    'webextension-polyfill': './stub-browser.mjs',
    'aw-client': './stub-aw-client.mjs',
    '../config': './stub-config.mjs',
    './client': './stub-client.mjs',
    '../storage': './stub-storage.mjs',
    '../capture-exclusions': './capture-exclusions.mjs',
    '../urlInTitle': './title-format.mjs',
    './helpers': './helpers.mjs',
    './browserFork': './browserFork.mjs',
    // Passes the browser-reported title through; url-in-title.test.mjs
    // covers the real one.
    './urlInTitle': './stub-url-in-title.mjs',
    'deep-equal': pathToFileURL(require.resolve('deep-equal')).href,
    'punycode.js': pathToFileURL(require.resolve('punycode.js/punycode.es6.js'))
        .href,
}

function transpile(source, fileName) {
    return ts.transpileModule(source, {
        fileName,
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            isolatedModules: true,
        },
    }).outputText
}

function rewriteImports(js) {
    return js.replace(
        /(\bfrom\s+|\bimport\s+)(['"])([^'"]+)\2/g,
        (_, kw, q, spec) => {
            if (!(spec in MODULE_MAP)) {
                throw new Error(`Unmapped import in production code: ${spec}`)
            }
            return `${kw}${q}${MODULE_MAP[spec]}${q}`
        },
    )
}

async function loadFixture() {
    const dir = await mkdtemp(join(tmpdir(), 'aw-tab-groups-'))
    const cleanup = () => rm(dir, { recursive: true, force: true })
    try {
        const stubs = {
            'stub-browser.mjs': STUB_BROWSER,
            'stub-storage.mjs': STUB_STORAGE,
            'stub-client.mjs': STUB_CLIENT,
            'stub-config.mjs': STUB_CONFIG,
            'stub-aw-client.mjs': STUB_AW_CLIENT,
            // A test can set globalThis.originalTitle to stand in for the
            // page's answer; otherwise the reported title passes through.
            'stub-url-in-title.mjs':
                'export const originalTitle = async (id, url, title) =>\n' +
                '    globalThis.originalTitle ? globalThis.originalTitle(id, url, title) : title\n',
        }
        for (const [name, source] of Object.entries(stubs)) {
            await writeFile(join(dir, name), source)
        }
        for (const name of ['browserFork', 'helpers', 'heartbeat']) {
            const source = await readFile(join(SRC_DIR, `${name}.ts`), 'utf8')
            const js = rewriteImports(transpile(source, `${name}.ts`))
            await writeFile(join(dir, `${name}.mjs`), js)
        }
        const exclusionsSource = await readFile(
            join(SRC_DIR, '../capture-exclusions.ts'),
            'utf8',
        )
        await writeFile(
            join(dir, 'capture-exclusions.mjs'),
            rewriteImports(
                transpile(exclusionsSource, 'capture-exclusions.ts'),
            ),
        )
        await writeFile(
            join(dir, 'title-format.mjs'),
            transpile(
                await readFile(join(SRC_DIR, '../urlInTitle.ts'), 'utf8'),
                'urlInTitle.ts',
            ),
        )
        const load = (name) => import(pathToFileURL(join(dir, name)).href)
        return {
            cleanup,
            heartbeat: await load('heartbeat.mjs'),
            helpers: await load('helpers.mjs'),
            browser: await load('stub-browser.mjs'),
            storage: await load('stub-storage.mjs'),
            client: await load('stub-client.mjs'),
        }
    } catch (error) {
        await cleanup()
        throw error
    }
}

const fixture = await loadFixture()
const { heartbeat, helpers, browser, storage, client } = fixture
after(() => fixture.cleanup())

const CLIENT = {}
const BASE = {
    url: 'https://example.com/',
    title: 'Example',
    audible: false,
    incognito: false,
    tabCount: 1,
}
const WORK = { tab_group: 'Work', tab_group_color: 'blue' }

let groups
let groupCalls

function makeTab(overrides = {}) {
    return {
        id: 1,
        url: 'https://example.com/',
        title: 'Example',
        audible: false,
        incognito: false,
        groupId: -1,
        ...overrides,
    }
}

function useTab(tab) {
    browser.state.tabs = [tab]
    browser.state.activeTabId = tab.id
    return tab
}

function sentData() {
    return client.sent.map((entry) => entry.data)
}

function deferred() {
    let resolve
    const promise = new Promise((r) => {
        resolve = r
    })
    return { promise, resolve }
}

function installChromeTabGroups(get) {
    globalThis.chrome = {
        tabGroups: {
            get,
        },
    }
}

beforeEach(() => {
    mock.method(console, 'debug', () => {})
    mock.method(console, 'warn', () => {})
    mock.method(console, 'error', () => {})
    client.sent.length = 0
    Object.assign(storage.state, {
        enabled: true,
        profile: undefined,
        stripUrlPath: false,
        heartbeatData: undefined,
    })
    browser.state.tabs = []
    browser.state.activeTabId = undefined
    groups = new Map([
        [7, { id: 7, title: 'Work', color: 'blue' }],
        [8, { id: 8, title: 'Second', color: 'red' }],
    ])
    groupCalls = []
    installChromeTabGroups(async (id) => {
        groupCalls.push(id)
        const group = groups.get(id)
        if (!group) throw new Error(`No group with id ${id}`)
        return group
    })
})

afterEach(() => {
    mock.restoreAll()
    delete globalThis.chrome
})

test('getTabGroup resolves title and color through chrome.tabGroups', async () => {
    assert.deepEqual(await helpers.getTabGroup(7), {
        title: 'Work',
        color: 'blue',
    })
    assert.deepEqual(groupCalls, [7])
})

test('getTabGroup keeps an empty title for unnamed groups', async () => {
    groups.set(9, { id: 9, title: '', color: 'grey' })
    assert.deepEqual(await helpers.getTabGroup(9), { title: '', color: 'grey' })
})

test('getTabGroup skips the lookup when the tab has no group', async () => {
    assert.equal(await helpers.getTabGroup(undefined), undefined)
    assert.equal(await helpers.getTabGroup(-1), undefined)
    assert.deepEqual(groupCalls, [])
})

test('getTabGroup returns undefined when tabGroups is unavailable', async () => {
    delete globalThis.chrome
    assert.equal(await helpers.getTabGroup(7), undefined)
    globalThis.chrome = {}
    assert.equal(await helpers.getTabGroup(7), undefined)
})

test('getTabGroup treats a rejected lookup as ungrouped', async () => {
    assert.equal(await helpers.getTabGroup(99), undefined)
})

test('grouped tab adds tab_group and tab_group_color to the event', async () => {
    useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [{ ...BASE, ...WORK }])
    assert.deepEqual(groupCalls, [7])
})

test('unnamed group sends an empty tab_group', async () => {
    groups.set(9, { id: 9, title: '', color: 'grey' })
    useTab(makeTab({ groupId: 9 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [
        { ...BASE, tab_group: '', tab_group_color: 'grey' },
    ])
})

test('ungrouped tabs send the unchanged event and skip the lookup', async () => {
    useTab(makeTab({ groupId: -1 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    const missingGroupId = makeTab()
    delete missingGroupId.groupId
    useTab(missingGroupId)
    await heartbeat.sendInitialHeartbeat(CLIENT)

    assert.deepEqual(sentData(), [BASE, BASE])
    assert.deepEqual(groupCalls, [])
})

test('browsers without tabGroups send the unchanged event', async () => {
    delete globalThis.chrome
    useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [BASE])
})

test('a rejected group lookup falls back to the original event and keeps the queue alive', async () => {
    useTab(makeTab({ groupId: 99 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [BASE])

    const next = useTab(makeTab({ groupId: -1, url: 'https://next.test/' }))
    await heartbeat.tabUpdatedListener(CLIENT)(next.id, { url: next.url }, next)
    assert.deepEqual(sentData().at(-1), { ...BASE, url: 'https://next.test/' })
})

test('moving a tab to another group sends the previous group before the new one', async () => {
    const tab = useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    tab.groupId = 8
    await heartbeat.tabUpdatedListener(CLIENT)(tab.id, { groupId: 8 }, tab)

    assert.deepEqual(sentData(), [
        { ...BASE, ...WORK },
        { ...BASE, ...WORK },
        { ...BASE, tab_group: 'Second', tab_group_color: 'red' },
    ])
})

test('removing a tab from its group sends the group event before the ungrouped one', async () => {
    const tab = useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    tab.groupId = -1
    await heartbeat.tabUpdatedListener(CLIENT)(tab.id, { groupId: -1 }, tab)

    assert.deepEqual(sentData(), [
        { ...BASE, ...WORK },
        { ...BASE, ...WORK },
        BASE,
    ])
})

test('a group rename is picked up by the heartbeat alarm', async () => {
    useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    groups.set(7, { id: 7, title: 'Renamed', color: 'blue' })
    await heartbeat.heartbeatAlarmListener(CLIENT)({ name: 'heartbeat' })

    assert.deepEqual(
        sentData().map((data) => data.tab_group),
        ['Work', 'Work', 'Renamed'],
    )
})

test('a tab update that changes only the group triggers a heartbeat', async () => {
    const tab = useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    tab.groupId = 8
    await heartbeat.tabUpdatedListener(CLIENT)(tab.id, { groupId: 8 }, tab)
    assert.equal(client.sent.length, 3)
})

test('starting and stopping audio on the active tab sends both transitions', async () => {
    const tab = useTab(makeTab())
    const onUpdated = heartbeat.tabUpdatedListener(CLIENT)
    await heartbeat.sendInitialHeartbeat(CLIENT)

    tab.audible = true
    await onUpdated(tab.id, { audible: true }, tab)
    tab.audible = false
    await onUpdated(tab.id, { audible: false }, tab)

    // Each transition closes the previous heartbeat before sending the new state.
    assert.deepEqual(
        sentData().map((data) => data.audible),
        [false, false, true, true, false],
    )
})

test('tab updates that only change the loading status are ignored', async () => {
    const tab = useTab(makeTab({ groupId: 7 }))
    await heartbeat.sendInitialHeartbeat(CLIENT)

    await heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { status: 'complete' },
        tab,
    )
    assert.equal(client.sent.length, 1)
})

test('tab update snapshot keeps only lightweight fields and the group id', async () => {
    let favIconReads = 0
    const tab = useTab(makeTab({ groupId: 7 }))
    Object.defineProperty(tab, 'favIconUrl', {
        enumerable: true,
        get() {
            favIconReads++
            return 'data:image/png;base64,AAAA'
        },
    })

    const pending = heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { url: 'https://example.com/' },
        tab,
    )
    // The event must use values from when it fired, not values read later.
    tab.title = 'Changed after event'
    tab.groupId = 8
    await pending

    assert.equal(favIconReads, 0)
    assert.deepEqual(sentData(), [{ ...BASE, ...WORK }])
})

test('slow group lookups keep overlapping updates in event order', async () => {
    const gate = deferred()
    const log = []
    installChromeTabGroups(async (id) => {
        log.push(`get:${id}`)
        if (id === 7) await gate.promise
        log.push(`resolve:${id}`)
        return groups.get(id)
    })

    const tab = useTab(makeTab({ groupId: 7, url: 'https://a.test/' }))
    const first = heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { url: 'https://a.test/' },
        tab,
    )

    tab.url = 'https://b.test/'
    tab.groupId = 8
    const second = heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { url: 'https://b.test/', groupId: 8 },
        tab,
    )

    // The second lookup must not start until the first queued heartbeat finishes.
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(log, ['get:7'])

    gate.resolve()
    await Promise.all([first, second])

    assert.deepEqual(log, ['get:7', 'resolve:7', 'get:8', 'resolve:8'])
    assert.deepEqual(
        client.sent.map((entry) => [entry.data.url, entry.data.tab_group]),
        [
            ['https://a.test/', 'Work'],
            ['https://a.test/', 'Work'],
            ['https://b.test/', 'Second'],
        ],
    )
    assert.deepEqual(storage.state.heartbeatData, {
        ...BASE,
        url: 'https://b.test/',
        tab_group: 'Second',
        tab_group_color: 'red',
    })
})

test('stripUrlPath records only scheme, host and port', async () => {
    storage.state.stripUrlPath = true
    useTab(makeTab({ url: 'https://user:pw@example.com:8443/a?q=1#x' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [
        { ...BASE, url: 'https://example.com:8443/' },
    ])
})

for (const [url, title, expected] of [
    // As reported by Chromium 161 while loading, and for good without a <title>.
    [
        'https://open.example/a%20b/%C3%A5?q=priv%20x&e=%2F#frag',
        'open.example/a b/å?q=priv x&e=%2F#frag',
        'open.example',
    ],
    ['https://www.open.example/a', 'open.example/a', 'open.example'],
    // Chromium cuts a longer one to 4096 characters, in the middle.
    [
        `https://open.example/a?state=${'x'.repeat(5000)}END`,
        `open.example/a?state=${'x'.repeat(2026)}...${'x'.repeat(2043)}END`,
        'open.example',
    ],
    [
        'https://xn--bcher-kva.example/books?id=1',
        'bücher.example/books?id=1',
        'bücher.example',
    ],
    [
        'https://user:pw@open.example:8443/a?q=1',
        'open.example:8443/a?q=1',
        'open.example:8443',
    ],
    [
        'https://open.example/%E0%A4',
        'https://open.example/%E0%A4',
        'open.example',
    ],
    // Latin-1: %E9 is no valid UTF-8 and stays, the space beside it is decoded.
    [
        'https://open.example/s?q=caf%E9%20x',
        'open.example/s?q=caf%E9 x',
        'open.example',
    ],
    // The same beside valid UTF-8, and a title with half a surrogate pair.
    [
        'https://open.example/caf%E9%C3%A5',
        'open.example/caf%E9å',
        'open.example',
    ],
    ['https://open.example/a', 'Cut \ud83d', 'Cut \ud83d'],
    // Firefox 159 decodes less.
    [
        'https://open.example/a%20b/%C3%A5?q=x%20y&e=%2F',
        'open.example/a%20b/å?q=x%20y&e=%2F',
        'open.example',
    ],
    ['https://example.xn--p1ai:8443/a', 'example.рф:8443/a', 'example.рф:8443'],
    ['https://example.xn--p1ai:8443/a', 'Own title', 'Own title'],
    ['https://open.example/doc?', 'open.example/doc?', 'open.example'],
    ['https://open.example/doc?#', 'open.example/doc?#', 'open.example'],
    // Chromium shows a local file by its name, Firefox by its address.
    ['file:///home/me/my%20notes.txt', 'my notes.txt', 'file:'],
    ['file:///home/me/notes.txt', 'file:///home/me/notes.txt', 'file:'],
    ['data:text/plain,secret%20token', 'data:text/plain,secret token', 'data:'],
    [
        'blob:https://open.example/0f-1',
        'blob:https://open.example/0f-1',
        'blob:',
    ],
    ['about:blank', 'about:blank', 'about:'],
    // The page's own titles stay.
    ['https://www.open.example/docs', 'open.example', 'open.example'],
    ['https://www.open.example/', 'open.example', 'open.example'],
    ['https://open.example/a', 'About open.example/a', 'About open.example/a'],
    ['https://open.example/a', 'other.example/a', 'other.example/a'],
]) {
    test(`stripUrlPath records ${title.slice(0, 60)} as ${expected}`, async () => {
        useTab(makeTab({ url, title }))
        // Remembered from before the setting was switched on
        await heartbeat.sendInitialHeartbeat(CLIENT)
        assert.equal(sentData()[0].title, title)
        client.sent.length = 0
        storage.state.stripUrlPath = true
        await heartbeat.sendInitialHeartbeat(CLIENT)
        assert.deepEqual(
            sentData().map((data) => data.title),
            [expected],
        )
        // Replaying the shortened event must not change it again
        client.sent.length = 0
        await heartbeat.sendInitialHeartbeat(CLIENT)
        assert.deepEqual(
            sentData().map((data) => data.title),
            [expected],
        )
        client.sent.length = 0
        useTab(makeTab({ url: 'https://next.example/', title: 'Next' }))
        await heartbeat.sendInitialHeartbeat(CLIENT)
        assert.deepEqual(
            sentData().map((data) => data.title),
            [expected, 'Next'],
        )
    })
}

test('stripUrlPath shortens a remembered URL title', async () => {
    useTab(
        makeTab({
            url: 'https://open.example/a?q=1',
            title: 'open.example/a?q=1',
        }),
    )
    await heartbeat.sendInitialHeartbeat(CLIENT)
    client.sent.length = 0
    storage.state.stripUrlPath = true
    useTab(makeTab({ url: 'https://next.example/', title: 'Next' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['open.example', 'Next'],
    )
})

test('stripUrlPath still decodes punycode hosts', async () => {
    storage.state.stripUrlPath = true
    useTab(makeTab({ url: 'https://xn--bcher-kva.example/books?id=1' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [{ ...BASE, url: 'https://bücher.example/' }])
})

test('turning stripUrlPath on also strips the page that was open before', async () => {
    useTab(makeTab({ url: 'https://example.com/a?b=c#d' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    client.sent.length = 0
    storage.state.stripUrlPath = true
    useTab(makeTab({ id: 2, url: 'https://other.example/x?y=z#w' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(
        sentData().map(({ url }) => url),
        ['https://example.com/', 'https://other.example/'],
    )
})

test('full URL is kept when stripUrlPath is off', async () => {
    useTab(makeTab({ url: 'https://example.com/a?q=1' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [
        { ...BASE, url: 'https://example.com/a?q=1' },
    ])
})

test('sanitizeUrl keeps scheme, host and non-default port', () => {
    const { sanitizeUrl } = helpers
    assert.equal(
        sanitizeUrl('https://example.com/a/b?q=secret#frag'),
        'https://example.com/',
    )
    assert.equal(
        sanitizeUrl('http://localhost:5600/#/timeline'),
        'http://localhost:5600/',
    )
    assert.equal(
        sanitizeUrl('https://example.com:443/x'),
        'https://example.com/',
    )
    assert.equal(
        sanitizeUrl('https://user:pass@example.com:8443/x'),
        'https://example.com:8443/',
    )
    assert.equal(sanitizeUrl('http://[::1]:3000/app'), 'http://[::1]:3000/')
    assert.equal(
        sanitizeUrl('https://xn--bcher-kva.example/path'),
        'https://xn--bcher-kva.example/',
    )
})

test('sanitizeUrl collapses host-less URLs to their scheme', () => {
    const { sanitizeUrl } = helpers
    assert.equal(sanitizeUrl('about:preferences'), 'about:')
    assert.equal(sanitizeUrl('file:///home/me/secret.pdf'), 'file:')
    assert.equal(sanitizeUrl('not a url'), 'not a url')
})

// Title-only updates (#304). Live-updating titles (price tickers, timers, unread
// counters) change every second or two; each change used to split the event.
// Distinct tab ids keep the module-level throttle state from leaking across tests.
test('rapid title-only updates on one URL send one heartbeat per interval', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T00:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 304, title: 'BTC 48,158.0' }))
    for (const price of ['48,158.0', '48,157.9', '48,158.3', '48,157.2']) {
        tab.title = `BTC ${price}`
        await heartbeat.tabUpdatedListener(CLIENT)(
            tab.id,
            { title: tab.title },
            tab,
        )
        t.mock.timers.tick(1500)
    }
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['BTC 48,158.0'],
    )

    t.mock.timers.tick(60_000)
    tab.title = 'BTC 48,160.1'
    await heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { title: tab.title },
        tab,
    )
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['BTC 48,158.0', 'BTC 48,158.0', 'BTC 48,160.1'],
    )
})

test('a URL change is not throttled by a recent title-only update', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T01:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 305, title: 'Ticker 1' }))
    await heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { title: tab.title },
        tab,
    )
    t.mock.timers.tick(1000)
    tab.url = 'https://example.com/next'
    tab.title = 'Next'
    await heartbeat.tabUpdatedListener(CLIENT)(tab.id, { url: tab.url }, tab)
    t.mock.timers.tick(1000)
    tab.title = 'Next page'
    await heartbeat.tabUpdatedListener(CLIENT)(
        tab.id,
        { title: tab.title },
        tab,
    )
    assert.deepEqual(
        sentData().map((data) => [data.url, data.title]),
        [
            ['https://example.com/', 'Ticker 1'],
            ['https://example.com/', 'Ticker 1'],
            ['https://example.com/next', 'Next'],
            ['https://example.com/next', 'Next'],
            ['https://example.com/next', 'Next page'],
        ],
    )
})

test('a background tab with a live title does not reset the active tab throttle', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T02:00:00Z'),
    })
    const active = makeTab({ id: 306, title: 'Active 1' })
    const background = makeTab({
        id: 307,
        url: 'https://example.org/',
        title: 'BG 1',
    })
    browser.state.tabs = [active, background]
    browser.state.activeTabId = active.id
    for (const n of [1, 2, 3]) {
        background.title = `BG ${n}`
        await heartbeat.tabUpdatedListener(CLIENT)(
            background.id,
            { title: background.title },
            background,
        )
        active.title = `Active ${n}`
        await heartbeat.tabUpdatedListener(CLIENT)(
            active.id,
            { title: active.title },
            active,
        )
        t.mock.timers.tick(1500)
    }
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['Active 1'],
    )
})

test('a background title update does not suppress the first change after activation', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T02:30:00Z'),
    })
    const active = makeTab({ id: 310, title: 'Active' })
    const background = makeTab({
        id: 311,
        url: 'https://mail.example.com/',
        title: 'Mail (3)',
    })
    browser.state.tabs = [active, background]
    browser.state.activeTabId = active.id

    // Dropped for a background tab: must not open a throttle window.
    background.title = 'Mail (4)'
    await heartbeat.tabUpdatedListener(CLIENT)(
        background.id,
        { title: background.title },
        background,
    )
    assert.deepEqual(sentData(), [])

    // Activation sends the current title, so the next change is a real one.
    browser.state.activeTabId = background.id
    await heartbeat.tabActivatedListener(CLIENT)({
        tabId: background.id,
        windowId: 1,
    })
    t.mock.timers.tick(1000)
    background.title = 'Mail (0)'
    await heartbeat.tabUpdatedListener(CLIENT)(
        background.id,
        { title: background.title },
        background,
    )
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['Mail (4)', 'Mail (4)', 'Mail (0)'],
    )

    // Throttling still applies once the titles of the activation have settled.
    t.mock.timers.tick(5000)
    background.title = 'Mail (1)'
    await heartbeat.tabUpdatedListener(CLIENT)(
        background.id,
        { title: background.title },
        background,
    )
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['Mail (4)', 'Mail (4)', 'Mail (0)'],
    )
})

for (const kind of ['URL', 'group']) {
    test(`a ${kind} change resets the title throttle when returning to the same URL`, async (t) => {
        t.mock.timers.enable({
            apis: ['Date'],
            now: Date.parse('2026-12-14T03:00:00Z'),
        })
        const tab = useTab(
            makeTab({
                id: kind === 'URL' ? 308 : 309,
                title: 'Ticker 1',
            }),
        )
        const update = heartbeat.tabUpdatedListener(CLIENT)
        await update(tab.id, { title: tab.title }, tab)

        t.mock.timers.tick(5000)
        if (kind === 'URL') {
            tab.url = 'https://example.com/next'
            tab.title = 'Next page'
            await update(tab.id, { url: tab.url }, tab)
            t.mock.timers.tick(5000)
            tab.url = BASE.url
            await update(tab.id, { url: tab.url }, tab)
        } else {
            tab.groupId = 7
            await update(tab.id, { groupId: tab.groupId }, tab)
        }
        const sendsBeforeTitle = client.sent.length

        t.mock.timers.tick(1000)
        tab.title = 'Real page title'
        await update(tab.id, { title: tab.title }, tab)
        assert.equal(client.sent.length, sendsBeforeTitle + 2)
        assert.equal(sentData().at(-1).title, 'Real page title')
        assert.equal(sentData().at(-1).url, BASE.url)
        assert.equal(
            sentData().at(-1).tab_group,
            kind === 'group' ? 'Work' : undefined,
        )

        // Resetting the window must not disable title throttling after the load.
        t.mock.timers.tick(5000)
        tab.title = 'Real page title (1)'
        await update(tab.id, { title: tab.title }, tab)
        assert.equal(client.sent.length, sendsBeforeTitle + 2)
    })
}

// Pages often set their title in stages while they load. Those titles are sent
// at once; a title that keeps changing after that is sampled by the alarm.
test('titles set while a page loads are sent at once, later churn is sampled', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T04:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 312, title: 'Old page' }))
    const update = heartbeat.tabUpdatedListener(CLIENT)
    tab.url = 'https://example.com/video'
    await update(tab.id, { url: tab.url }, tab)

    t.mock.timers.tick(200)
    tab.title = 'YouTube'
    await update(tab.id, { title: tab.title }, tab)
    t.mock.timers.tick(600)
    tab.title = 'Video name - YouTube'
    await update(tab.id, { title: tab.title }, tab)
    // A visit that ends here keeps the video's name, not the placeholder.
    assert.equal(sentData().at(-1).title, 'Video name - YouTube')

    // Once the page has loaded, a title that goes on changing is held back.
    t.mock.timers.tick(5_000)
    const sendsAfterLoad = client.sent.length
    for (const count of [1, 2, 3]) {
        t.mock.timers.tick(1_000)
        tab.title = `(${count}) Video name - YouTube`
        await update(tab.id, { title: tab.title }, tab)
    }
    assert.equal(client.sent.length, sendsAfterLoad)

    // The alarm must read the live tab, not the last title-only snapshot.
    t.mock.timers.tick(51_200)
    await heartbeat.heartbeatAlarmListener(CLIENT)({ name: 'heartbeat' })
    assert.equal(client.sent.length, sendsAfterLoad + 2)
    assert.equal(sentData().at(-1).title, '(3) Video name - YouTube')
    assert.equal(sentData().at(-1).url, tab.url)
    assert.equal(client.sent.at(-1).timestamp.getTime(), Date.now())
})

test('sound on a page with a ticking title is sent at once and does not free the title', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-24T03:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 311, title: '0:01', audible: false }))
    const update = heartbeat.tabUpdatedListener(CLIENT)
    await update(tab.id, { title: tab.title }, tab)
    client.sent.length = 0

    t.mock.timers.tick(6000)
    tab.title = '0:07'
    await update(tab.id, { title: tab.title }, tab)
    assert.equal(client.sent.length, 0, 'the title alone waits')

    t.mock.timers.tick(1000)
    tab.audible = true
    await update(tab.id, { audible: true }, tab)
    assert.deepEqual(
        sentData().map((data) => [data.title, data.audible]),
        [
            ['0:01', false],
            ['0:07', true],
        ],
    )

    t.mock.timers.tick(1000)
    tab.title = '0:09'
    await update(tab.id, { title: tab.title }, tab)
    assert.equal(client.sent.length, 2, 'the title still waits')
})

test('the heartbeat records the page title without the URL suffix', async (t) => {
    t.after(() => delete globalThis.originalTitle)
    const asked = []
    globalThis.originalTitle = async (id, url, title) => {
        asked.push([id, url, title])
        return 'Example'
    }
    useTab(makeTab({ title: 'Example - https://example.com/' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(asked, [
        [1, 'https://example.com/', 'Example - https://example.com/'],
    ])
    assert.deepEqual(sentData(), [BASE])
})

test('a tab that changed while its title was read is not sent', async (t) => {
    t.after(() => delete globalThis.originalTitle)
    globalThis.originalTitle = async () => undefined
    useTab(makeTab())
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [])
})

test('a title cleared while it was read is sent without the URL suffix', async (t) => {
    t.after(() => delete globalThis.originalTitle)
    const page = chromiumPage({ title: 'Old' })
    await page.inject()
    const { title } = page.document
    assert.equal(title, 'Old - example.com/')
    globalThis.originalTitle = (_id, url, reported) =>
        page.original(reported, url)

    page.document.title = ''
    await page.urlChanged()
    useTab(makeTab({ title }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    // From before the last write, so dropped rather than sent decorated.
    useTab(makeTab({ title: 'Older - example.com/' }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.deepEqual(sentData(), [{ ...BASE, title: 'Old' }])

    page.document.title = 'New'
    await page.urlChanged()
    useTab(makeTab({ title: page.document.title }))
    await heartbeat.sendInitialHeartbeat(CLIENT)
    assert.equal(sentData().at(-1).title, 'New')
})

test('a title update that sends nothing does not suppress the next title', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T06:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 330 }))
    const setTitle = async (title) => {
        tab.title = title
        await heartbeat.tabUpdatedListener(CLIENT)(tab.id, { title }, tab)
        t.mock.timers.tick(1500)
    }
    const titles = () => sentData().map((data) => data.title)

    // The page clears its title before it sets the new one.
    await setTitle('')
    assert.deepEqual(titles(), [])
    await setTitle('Inbox (1)')
    assert.deepEqual(titles(), ['Inbox (1)'])
    // That one was sent, so its window holds.
    await setTitle('Inbox (2)')
    assert.deepEqual(titles(), ['Inbox (1)'])

    // Tracking is paused while the title changes, then resumed.
    t.mock.timers.tick(60_000)
    storage.state.enabled = false
    await setTitle('Inbox (3)')
    storage.state.enabled = true
    client.sent.length = 0
    await setTitle('Inbox (4)')
    assert.deepEqual(titles(), ['Inbox (1)', 'Inbox (4)'])
})

test('a title update that fails before sending does not suppress the next title', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T07:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 331, title: 'First' }))
    const update = () =>
        heartbeat.tabUpdatedListener(CLIENT)(tab.id, { title: tab.title }, tab)
    Object.defineProperty(storage.state, 'profile', {
        configurable: true,
        get: () => {
            throw new Error('storage failed')
        },
    })
    try {
        await assert.rejects(update(), /storage failed/)
    } finally {
        Object.defineProperty(storage.state, 'profile', {
            configurable: true,
            writable: true,
            enumerable: true,
            value: undefined,
        })
    }
    t.mock.timers.tick(1500)
    tab.title = 'Second'
    await update()
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['Second'],
    )
})

test('a title set right after an empty one is sent, and the ones after it wait', async (t) => {
    t.mock.timers.enable({
        apis: ['Date'],
        now: Date.parse('2026-12-14T08:00:00Z'),
    })
    const tab = useTab(makeTab({ id: 332 }))
    // The browser reports these without waiting for the earlier ones to finish.
    const updates = ['', 'Inbox (1)', 'Inbox (2)'].map((title) => {
        tab.title = title
        return heartbeat.tabUpdatedListener(CLIENT)(
            tab.id,
            { title },
            { ...tab },
        )
    })
    await Promise.all(updates)
    assert.deepEqual(
        sentData().map((data) => data.title),
        ['Inbox (1)'],
    )
})

for (const delay of [0, 6000]) {
    test(`a queued old title cannot throttle a new activation after ${delay}ms`, async (t) => {
        t.mock.timers.enable({
            apis: ['Date'],
            now: Date.parse('2026-12-14T09:00:00Z'),
        })
        const tab = useTab(makeTab({ id: 340 + delay, title: 'Old title' }))
        const other = makeTab({ id: tab.id + 1, title: 'Other tab' })
        browser.state.tabs.push(other)
        const entered = deferred()
        const release = deferred()
        t.after(() => delete globalThis.originalTitle)
        globalThis.originalTitle = async (id, url, title) => {
            if (title === 'Blocking heartbeat') {
                entered.resolve()
                await release.promise
            }
            return title
        }
        const update = heartbeat.tabUpdatedListener(CLIENT)
        const activate = heartbeat.tabActivatedListener(CLIENT)
        const pending = [
            update(
                tab.id,
                { audible: true },
                { ...tab, title: 'Blocking heartbeat' },
            ),
        ]
        await entered.promise
        pending.push(update(tab.id, { title: tab.title }, { ...tab }))
        t.mock.timers.tick(delay)
        browser.state.activeTabId = other.id
        pending.push(activate({ tabId: other.id, windowId: 1 }))
        browser.state.activeTabId = tab.id
        pending.push(activate({ tabId: tab.id, windowId: 1 }))
        await new Promise((resolve) => setImmediate(resolve))
        // Let the new activation settle. An activation in another window can
        // prune its expired marker without changing this window's active tab.
        t.mock.timers.tick(6000)
        if (delay) {
            pending.push(activate({ tabId: other.id, windowId: 2 }))
        }
        tab.title = 'Final title'
        pending.push(update(tab.id, { title: tab.title }, { ...tab }))
        release.resolve()
        await Promise.all(pending)
        assert.equal(sentData().at(-1).title, 'Final title')
        // The new title still opens a window: subsequent churn is throttled.
        const count = client.sent.length
        tab.title = 'Final title (1)'
        await update(tab.id, { title: tab.title }, tab)
        assert.equal(client.sent.length, count)
    })
}
