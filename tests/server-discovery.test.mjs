// What the background worker does with a server it found by itself: who gets the
// stored API key, and how often it looks again. Real client, serverUrl and main
// modules on a synthetic loopback network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function loadSource(path, mocks, globals = {}) {
    const source = readFileSync(
        new URL(`../src/${path}`, import.meta.url),
        'utf8',
    )
    const exports = {}
    vm.runInNewContext(
        ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2020,
                esModuleInterop: true,
            },
        }).outputText,
        {
            exports,
            require(name) {
                assert.ok(name in mocks, `Unexpected dependency: ${name}`)
                return mocks[name]
            },
            console: { info() {}, debug() {}, error() {}, warn() {} },
            AbortController,
            setTimeout,
            clearTimeout,
            ...globals,
        },
    )
    return exports
}

const info = { hostname: 'h', version: 'v0.14.5', testing: false }

/** Settings loaded with key 'secret' stored; `servers` maps a port to the status
 *  it answers anything but `/api/0/info` with. */
async function settingsWith(servers, defaultAnswered = false) {
    const keysSent = []
    const fetch = async (url, init) => {
        const { port, pathname } = new URL(url)
        if (!(port in servers)) throw new Error('ECONNREFUSED')
        if (JSON.stringify(init).includes('secret')) keysSent.push(port)
        if (pathname === '/api/0/info')
            return { ok: true, status: 200, json: async () => info }
        return { ok: false, status: servers[port], json: async () => ({}) }
    }
    const { loadClientSettings } = loadSource(
        'background/client.ts',
        {
            '../config': { isDevelopment: false },
            'aw-client': { AWClient: class {} },
            'p-retry': (fn) => fn(),
            './helpers': {},
            './serverUrl': loadSource('background/serverUrl.ts', {}),
            '../storage': {
                getApiKey: async () => 'secret',
                getServerPort: async () => undefined,
            },
        },
        { fetch },
    )
    const client = {}
    const { source } = await loadClientSettings(client, defaultAnswered)
    assert.deepEqual(keysSent, [], 'discovery itself never sends the key')
    return { source, url: client.baseURL, token: client.token }
}

for (const status of [401, 422]) {
    test(`a discovered server never gets the stored key (answers ${status} without one)`, async () => {
        assert.deepEqual(await settingsWith({ 5611: status }), {
            source: 'discovered',
            url: 'http://127.0.0.1:5611',
            token: undefined,
        })
    })
}

test('the server on the default port gets the stored key as before', async () => {
    assert.deepEqual(await settingsWith({ 5600: 401 }), {
        source: 'default',
        url: 'http://127.0.0.1:5600',
        token: 'secret',
    })
})

test('leaving a fallback port goes to the default port the caller saw answer, not to another fallback', async () => {
    // The re-probe of 5600 would fail here (nothing listens), and 5611 is up.
    assert.deepEqual(await settingsWith({ 5611: 401 }, true), {
        source: 'default',
        url: 'http://127.0.0.1:5600',
        token: 'secret',
    })
})

test('tab events look for a server, or for a better one, at most every 30 s', async () => {
    let now = 1_000_000
    let searches = 0
    let defaultChecks = 0
    let defaultAnswers = false
    let hostname
    let hostnameLookups = 0
    let source = 'unresolved'
    let onTabEvent
    const event = { addListener() {} }
    let fire
    let ready
    const updated = {
        addListener(handler) {
            fire = handler
        },
    }
    const listener = (_client, wait) => {
        ready = wait
        return async () => {}
    }
    // A tab event: main's listener settles consent, then the heartbeat listener
    // waits for the server it was handed.
    onTabEvent = async () => {
        await fire(1, {}, {})
        await ready()
    }
    loadSource(
        'background/main.ts',
        {
            'webextension-polyfill': {
                runtime: {
                    onInstalled: event,
                    onStartup: event,
                    onMessage: event,
                    getURL: (path) => path,
                },
                alarms: { create() {}, onAlarm: event },
                tabs: {
                    onActivated: event,
                    onUpdated: updated,
                    onRemoved: event,
                },
                storage: { managed: {}, local: {} },
            },
            '../config': {
                heartbeat: { alarmName: 'a', intervalInSeconds: 60 },
                requireConsent: false,
            },
            './heartbeat': {
                heartbeatAlarmListener: listener,
                tabActivatedListener: listener,
                tabUpdatedListener: listener,
                tabRemovedListener() {},
                async restoreTabTitles() {},
                async sendInitialHeartbeat() {},
            },
            './client': {
                getClient: () => ({}),
                async defaultServerAnswers() {
                    defaultChecks++
                    return defaultAnswers
                },
                async loadClientSettings() {
                    searches++
                    return { url: '', source }
                },
                trackHostnameLookup: (lookup) => lookup,
                async detectHostname() {
                    hostnameLookups++
                    // Nobody to ask until a server is found.
                    return source === 'discovered' ? 'my-pc' : undefined
                },
            },
            './urlInTitle': { setupUrlInTitle() {} },
            './consent': {
                getIsConsentRequired: async () => false,
                installAction: () => 'enable',
            },
            '../storage': {
                async getBaseUrl() {},
                getHostname: async () => hostname,
                async setHostname(found) {
                    hostname = found
                },
                getConsentStatus: async () => ({ consent: true }),
                async setBaseUrl() {},
                waitForEnabled: () => new Promise(() => {}),
            },
        },
        { Date: { now: () => now } },
    )
    await onTabEvent() // joins the search made at startup
    for (let i = 0; i < 20; i++) await onTabEvent()
    assert.equal(searches, 1)
    assert.equal(hostnameLookups, 1)
    assert.equal(hostname, undefined)

    now += 30_000
    source = 'discovered'
    await onTabEvent()
    assert.equal(searches, 2)
    // Asked again now that somebody answers, or the bucket has no hostname.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(hostnameLookups, 2)
    assert.equal(hostname, 'my-pc')

    // Found on a fallback port: only the default port is asked again.
    now += 30_000
    for (let i = 0; i < 20; i++) await onTabEvent()
    assert.equal(defaultChecks, 1)
    assert.equal(searches, 2)

    // The real server is up on the default port: move there and stay.
    now += 30_000
    defaultAnswers = true
    source = 'default'
    await onTabEvent()
    assert.equal(searches, 3)
    now += 30_000
    await onTabEvent()
    assert.equal(defaultChecks, 2)
    assert.equal(searches, 3)
})

test('a server switch by discovery drops the heartbeat of the old server', async () => {
    const event = { addListener() {} }
    let stored = 'http://localhost:5611'
    const removed = []
    let onTabEvent
    let fire
    let ready
    const updated = {
        addListener(handler) {
            fire = handler
        },
    }
    const listener = (_client, wait) => {
        ready = wait
        return async () => {}
    }
    // A tab event: main's listener settles consent, then the heartbeat listener
    // waits for the server it was handed.
    onTabEvent = async () => {
        await fire(1, {}, {})
        await ready()
    }
    let now = 1_000_000
    let found = 'http://localhost:5600'
    const client = {}
    loadSource(
        'background/main.ts',
        {
            'webextension-polyfill': {
                runtime: {
                    onInstalled: event,
                    onStartup: event,
                    onMessage: event,
                    getURL: (path) => path,
                },
                alarms: { create() {}, onAlarm: event },
                tabs: {
                    onActivated: event,
                    onUpdated: updated,
                    onRemoved: event,
                },
                storage: {
                    managed: {},
                    local: {
                        async remove(key) {
                            removed.push(key)
                        },
                    },
                },
            },
            '../config': {
                heartbeat: { alarmName: 'a', intervalInSeconds: 60 },
                requireConsent: false,
            },
            './heartbeat': {
                heartbeatAlarmListener: listener,
                tabActivatedListener: listener,
                tabUpdatedListener: listener,
                tabRemovedListener() {},
                async restoreTabTitles() {},
                async sendInitialHeartbeat() {},
            },
            './client': {
                getClient: () => client,
                async loadClientSettings(c) {
                    c.baseURL = found
                    return { url: found, source: 'unresolved' }
                },
                trackHostnameLookup: (lookup) => lookup,
            },
            './urlInTitle': { setupUrlInTitle() {} },
            './consent': {
                getIsConsentRequired: async () => false,
                installAction: () => 'enable',
            },
            '../storage': {
                getBaseUrl: async () => stored,
                getHostname: async () => 'my-pc',
                getConsentStatus: async () => ({ consent: true }),
                async setBaseUrl(url) {
                    stored = url
                },
                waitForEnabled: () => new Promise(() => {}),
            },
        },
        { Date: { now: () => now } },
    )
    await onTabEvent() // startup: last life used 5611, this one falls back to 5600
    assert.deepEqual(removed, ['heartbeatData'])

    now += 30_000
    await onTabEvent() // same server again: the heartbeat stays
    assert.deepEqual(removed, ['heartbeatData'])

    now += 30_000
    found = 'http://localhost:5611'
    await onTabEvent() // discovery found aw-tauri on its fallback port
    assert.deepEqual(removed, ['heartbeatData', 'heartbeatData'])
})
