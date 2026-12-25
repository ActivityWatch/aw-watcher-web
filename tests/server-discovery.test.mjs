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

/** Settings loaded with key 'secret' stored; `servers` maps a port to its status
 *  for a request without a key (`Error` = gone after the info request). */
async function settingsWith(servers) {
    const keysSent = []
    const fetch = async (url, init) => {
        const { port, pathname } = new URL(url)
        if (!(port in servers)) throw new Error('ECONNREFUSED')
        if (JSON.stringify(init).includes('secret')) keysSent.push(port)
        if (pathname === '/api/0/info')
            return { ok: true, status: 200, json: async () => info }
        if (servers[port] instanceof Error) throw servers[port]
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
    const { source } = await loadClientSettings(client)
    assert.deepEqual(keysSent, [], 'discovery itself never sends the key')
    return { source, url: client.baseURL, token: client.token }
}

test('a discovered server that asks for a key gets the stored one', async () => {
    assert.deepEqual(await settingsWith({ 5611: 401 }), {
        source: 'discovered',
        url: 'http://127.0.0.1:5611',
        token: 'secret',
    })
})

test('a discovered server without authentication never sees the stored key', async () => {
    assert.deepEqual(await settingsWith({ 5611: 422 }), {
        source: 'discovered',
        url: 'http://127.0.0.1:5611',
        token: undefined,
    })
})

test('a discovered server that is gone again is looked for later', async () => {
    const found = await settingsWith({ 5611: new Error('ECONNRESET') })
    assert.equal(found.source, 'unresolved')
    assert.equal(found.url, 'http://127.0.0.1:5600')
})

test('the server on the default port gets the stored key as before', async () => {
    assert.deepEqual(await settingsWith({ 5600: 401 }), {
        source: 'default',
        url: 'http://127.0.0.1:5600',
        token: 'secret',
    })
})

test('while no server answers, tab events look for one at most every 30 s', async () => {
    let now = 1_000_000
    let searches = 0
    let source = 'unresolved'
    let onTabEvent
    const event = { addListener() {} }
    const listener = (_client, ready) => {
        onTabEvent = ready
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
                tabs: { onActivated: event, onUpdated: event },
                storage: { managed: {}, local: {} },
            },
            '../config': {
                heartbeat: { alarmName: 'a', intervalInSeconds: 60 },
            },
            './heartbeat': {
                heartbeatAlarmListener: listener,
                tabActivatedListener: listener,
                tabUpdatedListener: listener,
                async sendInitialHeartbeat() {},
            },
            './client': {
                getClient: () => ({}),
                async loadClientSettings() {
                    searches++
                    return { url: '', source }
                },
            },
            './consent': {},
            '../storage': {
                async setBaseUrl() {},
                waitForEnabled: () => new Promise(() => {}),
            },
        },
        { Date: { now: () => now } },
    )
    await onTabEvent() // joins the search made at startup
    for (let i = 0; i < 20; i++) await onTabEvent()
    assert.equal(searches, 1)

    now += 30_000
    source = 'discovered'
    await onTabEvent()
    assert.equal(searches, 2)

    now += 30_000
    await onTabEvent() // found: no more searches
    assert.equal(searches, 2)
})
