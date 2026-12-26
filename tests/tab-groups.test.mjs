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
    './helpers': './helpers.mjs',
    './browserFork': './browserFork.mjs',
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
