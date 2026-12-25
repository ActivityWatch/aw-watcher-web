// Install-time races between the extension's startup steps, run against the
// real storage, client and main modules with synthetic browser storage. No
// browser profile or network is accessed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function loadSource(path, mocks) {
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
        },
    )
    return exports
}

const noopEvent = { addListener() {}, removeListener() {} }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pick(state, keys) {
    return Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys])
            .filter((key) => state[key] !== undefined)
            .map((key) => [key, state[key]]),
    )
}

function storageArea(state) {
    const listeners = new Set()
    return {
        listeners,
        async get(keys) {
            return pick(state, keys)
        },
        async set(data) {
            Object.assign(state, data)
            const changes = Object.fromEntries(
                Object.entries(data).map(([k, v]) => [k, { newValue: v }]),
            )
            setTimeout(() => listeners.forEach((l) => l(changes)), 0)
        },
        async remove(keys) {
            for (const key of [keys].flat()) delete state[key]
        },
        onChanged: {
            addListener: (l) => listeners.add(l),
            removeListener: (l) => listeners.delete(l),
        },
    }
}

test('waitForEnabled sees an enable whose change event beats the read', async () => {
    const state = {}
    const local = storageArea(state)
    let raced = false
    // The install-time setEnabled(true) lands after this read is served, but
    // its change event is delivered before the read's response.
    local.get = async (keys) => {
        const snapshot = pick(state, keys)
        if (!raced) {
            raced = true
            state.enabled = true
            local.listeners.forEach((l) => l({ enabled: { newValue: true } }))
        }
        return snapshot
    }
    const storage = loadSource('storage.ts', {
        'webextension-polyfill': { storage: { local } },
    })
    const result = await Promise.race([
        storage.waitForEnabled().then(() => 'enabled'),
        delay(200).then(() => 'still waiting'),
    ])
    assert.equal(result, 'enabled')
    assert.equal(local.listeners.size, 0)
})

test('waitForEnabled resolves at once when already enabled', async () => {
    const local = storageArea({ enabled: true })
    const storage = loadSource('storage.ts', {
        'webextension-polyfill': { storage: { local } },
    })
    await storage.waitForEnabled()
    assert.equal(local.listeners.size, 0)
})

async function installAndSendInitialHeartbeat(getInfo) {
    const state = {}
    const installListeners = []
    const browser = {
        runtime: {
            onInstalled: { addListener: (l) => installListeners.push(l) },
            onStartup: noopEvent,
            onMessage: noopEvent,
            getURL: (path) => path,
        },
        storage: { managed: { async get() {} }, local: storageArea(state) },
        tabs: {
            async create() {},
            onActivated: noopEvent,
            onRemoved: noopEvent,
            onUpdated: noopEvent,
        },
        alarms: { create() {}, onAlarm: noopEvent },
    }
    const config = {
        isDevelopment: false,
        requireConsent: false,
        heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 },
    }
    const storage = loadSource('storage.ts', {
        'webextension-polyfill': browser,
    })
    const client = loadSource('background/client.ts', {
        '../config': config,
        'aw-client': {
            AWClient: class {
                baseURL = 'http://synthetic.invalid'
                getInfo = getInfo
            },
        },
        'p-retry': (fn) => fn(),
        './serverUrl': loadSource('background/serverUrl.ts', {}),
        './helpers': {
            emitNotification() {},
            getBrowser: async () => 'chrome',
            logHttpError() {},
        },
        './serverUrl': {
            discoverServerBaseUrl: async () => ({
                url: 'http://synthetic.invalid',
                source: 'default',
            }),
        },
        '../storage': storage,
    })
    const bucketIds = []
    loadSource('background/main.ts', {
        'webextension-polyfill': browser,
        '../config': config,
        './heartbeat': {
            heartbeatAlarmListener() {},
            async restoreTabTitles() {},
            async sendInitialHeartbeat() {
                bucketIds.push(await client.getBucketId())
            },
            tabActivatedListener() {},
            tabUpdatedListener() {},
        },
        './client': client,
        './urlInTitle': { setupUrlInTitle() {} },
        './consent': loadSource('background/consent.ts', {}),
        '../storage': storage,
    })
    await Promise.all(installListeners.map((l) => l({ reason: 'install' })))
    for (let i = 0; i < 100 && bucketIds.length === 0; i++) await delay(5)
    return bucketIds
}

test('the initial heartbeat after install waits for the hostname', async () => {
    const bucketIds = await installAndSendInitialHeartbeat(async () => {
        await delay(20)
        return { hostname: 'synthetic-host' }
    })
    assert.deepEqual(bucketIds, ['aw-watcher-web-chrome_synthetic-host'])
})

test('a failed hostname lookup still lets heartbeats through', async () => {
    const bucketIds = await installAndSendInitialHeartbeat(async () => {
        throw new Error('server down')
    })
    assert.deepEqual(bucketIds, ['aw-watcher-web-chrome'])
})
