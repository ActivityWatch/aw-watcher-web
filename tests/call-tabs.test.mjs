// Tests for the call-tabs bucket: the tab of a Meet, Zoom or Teams meeting is recorded whether or not
// it is in front, with or without sound (calls in a background tab). Production sources under src/background are transpiled with
// TypeScript into a temporary directory and run unmodified; only the browser,
// storage, client, config and aw-client modules are replaced with in-memory stubs.
//
// Run with: node --test tests/call-tabs.test.mjs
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
    query: async (query = {}) => {
      let tabs = [...state.tabs]
      if (query.active) tabs = tabs.filter((t) => t.id === state.activeTabId)
      return tabs
    },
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
  heartbeatData: undefined,
  browserName: 'chrome',
  browserNameUserSelected: false,
}
export const getEnabled = async () => state.enabled
export const getProfileName = async () => state.profile
export const getHeartbeatData = async () => state.heartbeatData
export const setHeartbeatData = async (data) => {
  state.heartbeatData = data
}
export const getBrowserName = async () => state.browserName
export const getBrowserNameUserSelected = async () => state.browserNameUserSelected
export const setBrowserName = async (name) => {
  state.browserName = name
}
`

const STUB_CLIENT = `
export const sent = []
export const getBucketId = async () => 'bucket'
export const sendHeartbeat = async (
  client, bucketId, timestamp, data, pulsetime, bucketType = 'web.tab.current',
) => {
  sent.push({ bucketId, bucketType, timestamp, data: structuredClone(data), pulsetime })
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
    './helpers': './helpers.mjs',
    './browserFork': './browserFork.mjs',
    'deep-equal': pathToFileURL(require.resolve('deep-equal')).href,
    'punycode.js': pathToFileURL(require.resolve('punycode.js')).href,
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
    const dir = await mkdtemp(join(tmpdir(), 'aw-call-tabs-'))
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
const ALARM = { name: 'heartbeat' }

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

const JIRA = makeTab({
    id: 1,
    url: 'https://x.atlassian.net/browse/A-1',
    title: 'Jira',
})
const MEET = makeTab({
    id: 2,
    url: 'https://meet.google.com/abc-defg-hij',
    title: 'Meet - Weekly',
    audible: true,
})

function callSent() {
    return client.sent.filter((e) => e.bucketType === 'web.tab.call')
}
function currentSent() {
    return client.sent.filter((e) => e.bucketType === 'web.tab.current')
}

beforeEach(() => {
    mock.method(console, 'debug', () => {})
    mock.method(console, 'warn', () => {})
    mock.method(console, 'error', () => {})
    client.sent.length = 0
    Object.assign(storage.state, {
        enabled: true,
        profile: undefined,
        heartbeatData: undefined,
    })
    browser.state.tabs = [{ ...JIRA }, { ...MEET }]
    browser.state.activeTabId = JIRA.id
})

afterEach(() => {
    mock.restoreAll()
})

test('a call tab is recorded while open behind another window, without sound', async () => {
    browser.state.tabs = [{ ...JIRA }, { ...MEET, audible: false }]

    await heartbeat.heartbeatAlarmListener(CLIENT)(ALARM)

    assert.equal(callSent().length, 1)
    assert.equal(callSent()[0].bucketId, 'bucket-call')
    assert.deepEqual(callSent()[0].data, {
        url: 'https://meet.google.com/abc-defg-hij',
        title: 'Meet - Weekly',
        incognito: false,
    })
    assert.equal(callSent()[0].pulsetime, 80)
    assert.equal(currentSent().length, 1)
})

test('only a call room is a call tab, not the Meet home nor another site', async () => {
    browser.state.tabs = [
        { ...JIRA },
        makeTab({
            id: 3,
            url: 'https://meet.google.com/landing',
            title: 'Meet',
        }),
        makeTab({ id: 4, url: 'https://meet.google.com/', title: 'Meet' }),
        makeTab({
            id: 5,
            url: 'https://example.com/meet.google.com/abc-defg-hij',
            title: 'x',
        }),
        makeTab({
            id: 6,
            url: 'https://meet.google.com/abc-defg-hij?authuser=0',
            title: 'Meet - A',
        }),
        makeTab({
            id: 7,
            url: 'https://us02web.zoom.us/wc/123/join',
            title: 'Zoom',
        }),
        makeTab({ id: 8, url: 'https://zoom.us/wc/join/1', title: 'Zoom 2' }),
        makeTab({
            id: 9,
            url: 'https://notzoom.us/wc/x',
            title: 'Look-alike host',
        }),
        makeTab({
            id: 10,
            url: 'https://evil.example/?r=zoom.us/wc/x',
            title: 'Zoom in the query',
        }),
        makeTab({
            id: 11,
            url: 'https://zoom.us/meeting/123',
            title: 'Zoom, not the web client',
        }),
    ]

    await heartbeat.heartbeatAlarmListener(CLIENT)(ALARM)

    assert.deepEqual(
        callSent().map((e) => e.data.title),
        ['Meet - A', 'Zoom', 'Zoom 2'],
    )
})

test('a Teams meeting is a call tab, its chat and calendar are not', async () => {
    browser.state.tabs = [
        { ...JIRA },
        makeTab({
            id: 3,
            url: 'https://teams.microsoft.com/v2/',
            title: 'Chat | Microsoft Teams',
        }),
        makeTab({
            id: 4,
            url: 'https://teams.microsoft.com/v2/#/calendar',
            title: 'Calendar',
        }),
        makeTab({
            id: 5,
            url: 'https://teams.microsoft.com/v2/#/conversations/19:abc@thread.v2',
            title: 'Chat 2',
        }),
        makeTab({
            id: 6,
            url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=x',
            title: 'Join',
        }),
        makeTab({
            id: 7,
            url: 'https://teams.microsoft.com/meet/123456789?p=abc',
            title: 'Short link',
        }),
        makeTab({
            id: 8,
            url: 'https://teams.microsoft.com/v2/?meetingjoin=true#/meet/123456789',
            title: 'Web app',
        }),
        makeTab({
            id: 9,
            url: 'https://teams.live.com/meet/987654321?p=abc',
            title: 'Personal',
        }),
        makeTab({
            id: 10,
            url: 'https://teams.cloud.microsoft/v2/?meetingjoin=true',
            title: 'New domain',
        }),
        makeTab({
            id: 11,
            url: 'https://teams.microsoft.com/_#/pre-join-calling/19:meeting_abc',
            title: 'Pre-join',
        }),
        makeTab({
            id: 12,
            url: 'https://example.com/?u=https://teams.microsoft.com/meet/1',
            title: 'Other site',
        }),
        makeTab({
            id: 13,
            url: 'https://teams.microsoft.com.evil.example/meet/1',
            title: 'Lookalike',
        }),
    ]

    await heartbeat.heartbeatAlarmListener(CLIENT)(ALARM)

    assert.deepEqual(
        callSent().map((e) => e.data.title),
        ['Join', 'Short link', 'Web app', 'Personal', 'New domain', 'Pre-join'],
    )
})

test('a disabled watcher sends no call tab', async () => {
    storage.state.enabled = false

    await heartbeat.heartbeatAlarmListener(CLIENT)(ALARM)

    assert.equal(callSent().length, 0)
})

test('a failing call lookup does not stop the active-tab heartbeat', async () => {
    const query = browser.default.tabs.query
    let failed = false
    let lookups = 0
    browser.default.tabs.query = async (q = {}) => {
        // the first lookup of all the tabs counts them when the event fires (#284); the second is
        // the call one, which must not cost the heartbeat
        if (!q.active && ++lookups === 2) {
            failed = true
            throw new Error('boom')
        }
        return query(q)
    }
    try {
        await heartbeat.heartbeatAlarmListener(CLIENT)(ALARM)
    } finally {
        browser.default.tabs.query = query
    }

    assert.equal(failed, true)
    assert.equal(callSent().length, 0)
    assert.equal(currentSent().length, 1)
})

test('leaving a call tab records it before it goes to the back', async () => {
    browser.state.tabs = [{ ...JIRA }, { ...MEET, audible: false }]
    browser.state.activeTabId = MEET.id

    await heartbeat.tabActivatedListener(CLIENT)({ tabId: JIRA.id })

    assert.equal(callSent().length, 1)
})
