// Execute the real install listener, consent gate and storage accessors with
// synthetic browser storage. No browser profile or network is accessed.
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

function startBackground({
    enabled,
    consent,
    requireConsent,
    managed,
    beforePause,
    titlesRestored,
}) {
    const state = { enabled, consent, hostname: 'synthetic-host' }
    const listeners = []
    const enabledWrites = []
    const consentPages = []
    const collectionCalls = []
    const events = {}
    const storageListeners = new Set()
    const noopEvent = { addListener() {}, removeListener() {} }
    const event = (name) => ({
        addListener(listener) {
            events[name] = listener
        },
    })
    const browser = {
        runtime: {
            onInstalled: {
                addListener: (listener) => listeners.push(listener),
            },
            onStartup: noopEvent,
            onMessage: noopEvent,
            getURL: (path) => path,
        },
        storage: {
            managed: {
                async get() {
                    return await managed
                },
            },
            local: {
                async get(keys) {
                    return Object.fromEntries(
                        (Array.isArray(keys) ? keys : [keys])
                            .filter((key) => state[key] !== undefined)
                            .map((key) => [key, state[key]]),
                    )
                },
                async set(data) {
                    if (data.enabled === false && beforePause)
                        await beforePause(state)
                    if ('enabled' in data) enabledWrites.push(data.enabled)
                    Object.assign(state, data)
                    const changes = Object.fromEntries(
                        Object.entries(data).map(([key, newValue]) => [
                            key,
                            { newValue },
                        ]),
                    )
                    for (const listener of storageListeners) listener(changes)
                },
                onChanged: {
                    addListener: (listener) => storageListeners.add(listener),
                    removeListener: (listener) =>
                        storageListeners.delete(listener),
                },
                async remove(keys) {
                    for (const key of [keys].flat()) delete state[key]
                },
            },
        },
        tabs: {
            async create(tab) {
                consentPages.push(tab)
            },
            onActivated: event('activated'),
            onRemoved: event('removed'),
            onUpdated: event('updated'),
        },
        alarms: { create() {}, onAlarm: event('alarm') },
    }
    const storage = loadSource('storage.ts', {
        'webextension-polyfill': browser,
    })
    const collect = (name) => async () => {
        collectionCalls.push({ name, enabled: await storage.getEnabled() })
    }
    loadSource('background/main.ts', {
        'webextension-polyfill': browser,
        '../config': {
            requireConsent,
            heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 },
        },
        './heartbeat': {
            heartbeatAlarmListener: () => collect('alarm'),
            restoreTabTitles: () => titlesRestored,
            sendInitialHeartbeat: collect('initial'),
            tabActivatedListener: () => collect('activated'),
            tabUpdatedListener: () => collect('updated'),
        },
        './client': {
            getClient: () => ({ baseURL: 'http://synthetic.invalid' }),
            async loadClientSettings() {
                return { url: 'http://synthetic.invalid', source: 'default' }
            },
            async detectHostname() {
                return 'synthetic-host'
            },
            trackHostnameLookup: (lookup) => lookup,
        },
        './urlInTitle': { setupUrlInTitle() {} },
        './consent': loadSource('background/consent.ts', {}),
        '../storage': storage,
    })
    return {
        state,
        enabledWrites,
        consentPages,
        listeners,
        events,
        collectionCalls,
        storage,
    }
}

async function install({ reason, ...options }) {
    const background = startBackground(options)
    for (const listener of background.listeners) await listener({ reason })
    return background
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

for (const reason of ['install', 'update']) {
    test(`Firefox ${reason}: startup and events wait for delayed consent decision`, async () => {
        let resolveManaged
        const managed = new Promise((resolve) => {
            resolveManaged = resolve
        })
        const background = startBackground({
            enabled: true,
            requireConsent: true,
            managed,
        })
        const installing = Promise.all(
            background.listeners.map((listener) => listener({ reason })),
        )
        const pendingEvents = Promise.all([
            background.events.alarm({ name: 'heartbeat' }),
            background.events.activated({ tabId: 1 }),
            background.events.updated(1, { title: 'Private tab' }, {}),
        ])
        await flush()
        assert.deepEqual(
            background.collectionCalls,
            [],
            'no collection entry point may run before consent is known',
        )

        resolveManaged({})
        await installing
        await pendingEvents
        await flush()
        assert.equal(background.state.enabled, false)
        assert.ok(
            background.collectionCalls.every((call) => call.enabled === false),
        )
        assert.ok(
            !background.collectionCalls.some((call) => call.name === 'initial'),
        )

        // The real consent page writes consent first, then enables collection.
        await background.storage.setConsentStatus({
            consent: true,
            required: true,
        })
        await background.storage.setEnabled(true)
        await flush()
        assert.ok(
            background.collectionCalls.some(
                (call) => call.name === 'initial' && call.enabled,
            ),
        )
    })
}

test('no tab event is handled before the tab titles are restored', async () => {
    let restored
    const titlesRestored = new Promise((resolve) => {
        restored = resolve
    })
    const background = startBackground({ enabled: true, titlesRestored })
    const events = Promise.all([
        background.events.alarm({ name: 'heartbeat' }),
        background.events.activated({ tabId: 1 }),
        background.events.updated(1, { url: 'http://site.test/' }, {}),
    ])
    await flush()
    assert.deepEqual(background.collectionCalls, [])
    restored()
    await events
    await flush()
    assert.deepEqual(
        background.collectionCalls.map((call) => call.name).sort(),
        ['activated', 'alarm', 'initial', 'updated'],
    )
})

test('Firefox acceptance during the managed read is preserved', async () => {
    let resolveManaged
    const managed = new Promise((resolve) => {
        resolveManaged = resolve
    })
    const background = startBackground({
        enabled: true,
        requireConsent: true,
        managed,
    })
    await flush()
    await background.storage.setConsentStatus({ consent: true, required: true })
    await background.storage.setEnabled(true)
    resolveManaged({})
    await flush()
    assert.equal(background.state.consent, true)
    assert.equal(background.state.enabled, true)
    assert.deepEqual(background.enabledWrites, [true])
    assert.ok(
        background.collectionCalls.some(
            (call) => call.name === 'initial' && call.enabled,
        ),
    )
})

test('Firefox acceptance racing the pause write is not overwritten', async () => {
    const background = startBackground({
        enabled: true,
        requireConsent: true,
        beforePause(state) {
            // Another extension page accepts after the gate read its snapshot.
            state.consent = true
            state.enabled = true
        },
    })
    await flush()
    assert.equal(background.state.consent, true)
    assert.equal(background.state.enabled, true)
    assert.ok(
        background.collectionCalls.some(
            (call) => call.name === 'initial' && call.enabled,
        ),
    )
})

test('Firefox startup without onInstalled also waits for consent and stays paused', async () => {
    let resolveManaged
    const managed = new Promise((resolve) => {
        resolveManaged = resolve
    })
    const background = startBackground({
        enabled: true,
        requireConsent: true,
        managed,
    })
    await flush()
    assert.deepEqual(background.collectionCalls, [])
    resolveManaged({})
    await flush()
    assert.equal(background.state.enabled, false)
    assert.deepEqual(background.collectionCalls, [])
    assert.equal(background.consentPages.length, 0)
})

const consentModes = [
    { name: 'Chromium', requireConsent: false },
    { name: 'Firefox user consent', requireConsent: true, consent: true },
    {
        name: 'Firefox managed consent',
        requireConsent: true,
        managed: { consentOfflineDataCollection: true },
    },
]

for (const mode of consentModes) {
    test(`${mode.name}: startup collects only when already enabled`, async () => {
        for (const enabled of [false, true]) {
            const background = startBackground({ ...mode, enabled })
            await flush()
            assert.equal(background.collectionCalls.length, enabled ? 1 : 0)
            if (enabled)
                assert.equal(background.collectionCalls[0].name, 'initial')
            assert.deepEqual(background.enabledWrites, [])
            assert.equal(background.consentPages.length, 0)
        }
    })
    for (const reason of ['install', 'update', 'chrome_update']) {
        for (const enabled of [undefined, false, true]) {
            test(`${mode.name}: ${reason} with enabled=${enabled}`, async () => {
                const result = await install({ ...mode, reason, enabled })
                const paused = reason !== 'install' && enabled === false
                assert.equal(result.state.enabled, !paused)
                assert.deepEqual(result.enabledWrites, paused ? [] : [true])
                assert.equal(result.consentPages.length, 0)
            })
        }
    }
}

for (const reason of ['install', 'update']) {
    for (const enabled of [undefined, false, true]) {
        test(`Firefox without consent: ${reason} with enabled=${enabled}`, async () => {
            const result = await install({
                reason,
                enabled,
                requireConsent: true,
            })
            // Consent pending must pause collection, even when enabled was true.
            assert.equal(result.state.enabled, false)
            assert.deepEqual(result.enabledWrites, [false])
            assert.equal(result.consentPages.length, 1)
            assert.equal(result.consentPages[0].url, 'src/consent/index.html')
            assert.equal(result.state.consentRequired, true)
        })
    }
}
