// The number of open tabs without copying them all: tabs.query({}) hands over
// every favicon, too, which is megabytes for people with thousands of tabs (#193).
//
// Run with: node --test tests/tab-count.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { event, loadModule } from './load-module.mjs'

function setup(count) {
    const state = {
        tabs: Array.from({ length: count }, (_, id) => ({ id })),
        queries: 0,
        now: 1e12,
    }
    const tabs = {
        onCreated: event(),
        onRemoved: event(),
        onReplaced: event(),
        query: async () => {
            state.queries++
            return [...state.tabs]
        },
    }
    const { getTabCount, trackTabCount } = loadModule(
        'src/background/helpers.ts',
        {
            'webextension-polyfill': { tabs },
            'aw-client': {},
            '../storage': {},
        },
        { Date: { now: () => state.now } },
    )
    trackTabCount()
    return { state, tabs, getTabCount }
}

test('all tabs are asked for once, not for every heartbeat', async () => {
    const { state, tabs, getTabCount } = setup(3371)
    for (let i = 0; i < 50; i++) assert.equal(await getTabCount(), 3371)
    await tabs.onCreated.emit({ id: 5000 })
    assert.equal(await getTabCount(), 3372)
    await tabs.onRemoved.emit(5000)
    await tabs.onRemoved.emit(7)
    assert.equal(await getTabCount(), 3370)
    assert.equal(state.queries, 1)
})

test('tabs that open or close while the first query runs are counted right', async () => {
    const { tabs, getTabCount } = setup(3)
    let answer
    tabs.query = () => new Promise((resolve) => (answer = resolve))
    const count = getTabCount()
    await tabs.onRemoved.emit(0)
    // Two open and one closes, so that ignoring either changes the number.
    await tabs.onCreated.emit({ id: 3 })
    await tabs.onCreated.emit({ id: 4 })
    // Taken before the browser noticed any of it.
    answer([{ id: 0 }, { id: 1 }, { id: 2 }])
    assert.equal(await count, 4)
})

test('a tab that was announced and is in the answer counts once', async () => {
    const { tabs, getTabCount } = setup(2)
    let answer
    tabs.query = () => new Promise((resolve) => (answer = resolve))
    const count = getTabCount()
    await tabs.onCreated.emit({ id: 2 })
    answer([{ id: 0 }, { id: 1 }, { id: 2 }])
    assert.equal(await count, 3)
})

test('a tab that gets a new id stays one tab', async () => {
    const { tabs, getTabCount } = setup(2)
    await getTabCount()
    await tabs.onReplaced.emit(9, 1)
    assert.equal(await getTabCount(), 2)
    await tabs.onRemoved.emit(9)
    assert.equal(await getTabCount(), 1)
})

test('a failed query is repeated', async () => {
    const { tabs, getTabCount } = setup(4)
    const { query } = tabs
    tabs.query = async () => {
        throw new Error('not now')
    }
    await assert.rejects(getTabCount())
    tabs.query = query
    assert.equal(await getTabCount(), 4)
})

test('a missed event is put right within the hour', async () => {
    const { state, tabs, getTabCount } = setup(3)
    await getTabCount()
    state.tabs.pop() // closed, and nobody said so
    state.now += 59 * 60 * 1000
    assert.equal(await getTabCount(), 3)
    state.now += 60 * 1000
    assert.equal(await getTabCount(), 2)
    await tabs.onCreated.emit({ id: 8 })
    assert.equal(await getTabCount(), 3)
    assert.equal(state.queries, 2)
})

test('the background script follows the tabs from the start', async () => {
    const calls = []
    const nothing = async () => {}
    const quiet = event()
    loadModule('src/background/main.ts', {
        'webextension-polyfill': {
            runtime: {
                onInstalled: quiet,
                onMessage: quiet,
                onStartup: quiet,
            },
            storage: { managed: { get: nothing } },
            tabs: { onActivated: quiet, onRemoved: quiet, onUpdated: quiet },
            alarms: { create() {}, onAlarm: quiet },
        },
        '../config': { heartbeat: { alarmName: 'h', intervalInSeconds: 60 } },
        './heartbeat': {
            restoreTabTitles: nothing,
            sendInitialHeartbeat: nothing,
        },
        './helpers': { trackTabCount: () => calls.push('trackTabCount') },
        './client': {
            getClient: () => ({}),
            loadClientSettings: nothing,
            trackHostnameLookup: (lookup) => lookup,
            detectHostname: nothing,
        },
        './consent': {
            getIsConsentRequired: async () => false,
            installAction: () => 'enable',
        },
        './urlInTitle': { setupUrlInTitle() {} },
        '../storage': {
            getConsentStatus: async () => ({}),
            getHostname: async () => 'host',
            setBaseUrl: nothing,
            setEnabled: nothing,
            setHostname: nothing,
            waitForEnabled: nothing,
        },
    })
    // Before anything is awaited: later, tabs could open unseen.
    assert.deepEqual(calls, ['trackTabCount'])
})
