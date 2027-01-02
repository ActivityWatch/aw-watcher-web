// The `focused` field says whether the browser had keyboard focus
// (ActivityWatch/aw-watcher-web#365). Real main.ts, heartbeat.ts, helpers.ts and
// storage.ts; the fake server merges heartbeats as aw-core does.
import assert from 'node:assert/strict'
import test from 'node:test'
import { event, flush, loadModule } from './load-module.mjs'

function setup(t, { windows = true, background = false } = {}) {
    t.mock.timers.enable({
        apis: ['Date', 'setTimeout', 'setInterval'],
        now: 0,
    })
    const state = { enabled: true }
    const local = {
        get: async (keys) =>
            Object.fromEntries(
                [keys]
                    .flat()
                    .filter((key) => key in state)
                    .map((key) => [key, state[key]]),
            ),
        set: async (data) => {
            w.writes++
            Object.assign(state, structuredClone(data))
        },
        onChanged: { addListener() {}, removeListener() {} },
    }
    const page = (id) => ({
        id,
        url: `https://${id}.test/`,
        title: `${id}`,
        active: true,
        incognito: false,
    })
    const w = {
        focused: true,
        tab: page(1),
        events: [],
        sends: [],
        writes: 0,
    }
    const api = {
        storage: {
            local,
            session: { get: async () => ({}), set: async () => {} },
        },
        tabs: {
            get: async () => w.tab,
            query: async () => [w.tab],
            onActivated: event(),
            onCreated: event(),
            onRemoved: event(),
            onUpdated: event(),
        },
        runtime: {
            onInstalled: event(),
            onMessage: event(),
            onStartup: event(),
        },
        alarms: { create() {}, onAlarm: event() },
    }
    if (windows)
        api.windows = {
            getLastFocused: async () => ({ focused: w.focused }),
            onFocusChanged: event(),
        }
    const sendHeartbeat = async (_client, _bucket, timestamp, data, pulse) => {
        await w.sending?.()
        const time = timestamp.getTime()
        w.sends.push({ time, data: structuredClone(data) })
        const last = w.events.at(-1)
        const key = JSON.stringify(data)
        if (
            last?.key === key &&
            time >= last.start &&
            time <= last.end + pulse * 1000
        )
            last.end = Math.max(last.end, time)
        else w.events.push({ key, data, start: time, end: time })
    }
    const load = () =>
        loadModule(`src/background/${background ? 'main' : 'heartbeat'}.ts`, {
            'webextension-polyfill': { __esModule: true, default: api },
            'aw-client': {},
            './client': {
                getBucketId: async () => 'bucket',
                sendHeartbeat,
                getClient: () => ({}),
                loadClientSettings: async () => {},
                trackHostnameLookup: (lookup) => lookup,
                detectHostname: async () => undefined,
            },
            './urlInTitle': {
                originalTitle: async (_id, _url, title) => title,
                setupUrlInTitle() {},
            },
        })
    return Object.assign(w, {
        api,
        state,
        page,
        heartbeat: load(),
        // Not with main.ts, whose listeners would stay.
        restart: () => (w.heartbeat = load()),
        at: (ms) => t.mock.timers.setTime(ms),
        alarm: () =>
            w.heartbeat.heartbeatAlarmListener({})({ name: 'heartbeat' }),
        spans: () =>
            w.events.map(({ data, start, end }) => [data.focused, start, end]),
    })
}

for (const focused of [true, false]) {
    test(`a tab is recorded with focused: ${focused}`, async (t) => {
        const w = setup(t)
        w.focused = focused
        await w.alarm()
        assert.equal(w.events[0].data.focused, focused)
        assert.equal(w.events[0].data.url, 'https://1.test/')
    })
}

test('without a windows API the field is left out', async (t) => {
    const w = setup(t, { windows: false })
    await w.alarm()
    assert.equal(w.events.length, 1)
    assert.equal('focused' in w.events[0].data, false)
})

test('when asking for the window fails the field is left out', async (t) => {
    const w = setup(t)
    w.api.windows.getLastFocused = async () => {
        throw new Error('No current window')
    }
    await w.alarm()
    assert.equal(w.events.length, 1)
    assert.equal('focused' in w.events[0].data, false)
})

test('a change of focus alone ends the event and starts a new one', async (t) => {
    const w = setup(t)
    await w.alarm()
    w.at(25_000)
    await w.heartbeat.checkFocus({})
    w.at(30_000)
    w.focused = false
    await w.alarm()
    w.at(60_000)
    await w.alarm()
    assert.deepEqual(w.spans(), [
        [true, 0, 24_999],
        [false, 25_000, 60_000],
    ])
})

for (const kind of ['alarm', 'activation', 'update']) {
    test(`a queued ${kind} records the focus at the time of its event`, async (t) => {
        const w = setup(t)
        let release
        w.sending = () =>
            new Promise((resolve) => {
                w.sending = undefined
                release = resolve
            })
        const first = w.alarm()
        await flush()
        w.at(30_000)
        const queued =
            kind === 'alarm'
                ? w.alarm()
                : kind === 'activation'
                  ? w.heartbeat.tabActivatedListener({})({ tabId: 1 })
                  : w.heartbeat.tabUpdatedListener({})(
                        1,
                        { title: w.tab.title },
                        w.tab,
                    )
        await flush()
        w.focused = false
        release()
        await Promise.all([first, queued])
        assert.equal(w.sends.at(-1).time, 30_000)
        assert.equal(w.sends.at(-1).data.focused, true)
    })
}

// Lets the time pass that the listener waits for the focus to settle.
async function settle(t) {
    t.mock.timers.tick(200)
    await flush()
}

test('a focus event records a loss as of its arrival, without waiting for the alarm', async (t) => {
    const w = setup(t)
    const onFocusChanged = w.heartbeat.windowFocusChangedListener({})
    await w.alarm()
    w.at(10_000)
    w.focused = false
    onFocusChanged()
    await settle(t)
    assert.deepEqual(w.spans(), [
        [true, 0, 9_999],
        [false, 10_000, 10_200],
    ])
})

test('"no window" on the way to another window records no loss of focus', async (t) => {
    const w = setup(t)
    const onFocusChanged = w.heartbeat.windowFocusChangedListener({})
    await w.alarm()
    w.at(10_000)
    // Chromium: WINDOW_ID_NONE first, the other window right after it.
    w.focused = false
    onFocusChanged(-1)
    t.mock.timers.tick(20)
    w.focused = true
    w.tab = w.page(2)
    onFocusChanged(2)
    await settle(t)
    assert.deepEqual(
        w.sends.slice(1).map(({ data }) => [data.url, data.focused]),
        [
            ['https://1.test/', true],
            ['https://2.test/', true],
        ],
    )
})

// Loads main.ts and lets it send its initial heartbeat.
async function startBackground(t, options) {
    const w = setup(t, { ...options, background: true })
    await flush()
    return w
}

test('the background records the focus from startup and at each focus event', async (t) => {
    const w = await startBackground(t)
    assert.deepEqual(w.spans(), [[true, 0, 0]])
    w.at(10_000)
    w.focused = false
    await w.api.windows.onFocusChanged.emit(-1)
    await settle(t)
    assert.deepEqual(w.spans(), [
        [true, 0, 9_999],
        [false, 10_000, 10_200],
    ])
})

// What the offscreen document sends.
async function keepAlive(w) {
    await w.api.runtime.onMessage.emit({ type: 'KEEP_ALIVE' })
    await flush()
}

test('a change of focus no event reported is recorded at the next keep-alive', async (t) => {
    const w = await startBackground(t)
    // Hidden from 7 to 55 s, which the alarm at 60 s alone would miss.
    w.at(5_000)
    await keepAlive(w)
    w.at(7_000)
    w.focused = false
    w.at(10_000)
    await keepAlive(w)
    w.at(40_000)
    await keepAlive(w)
    w.at(55_000)
    w.focused = true
    w.at(60_000)
    await keepAlive(w)
    // The loss counts from when focus was last seen, a gain from its sample.
    assert.deepEqual(w.spans(), [
        [true, 0, 4_999],
        [false, 5_000, 59_999],
        [true, 60_000, 60_000],
    ])
    assert.equal(w.sends.length, 6)
})

test('without a keep-alive a backdated loss leaves no gap before the next alarm', async (t) => {
    const w = setup(t)
    await w.alarm()
    w.at(50_000)
    w.focused = false
    for (const at of [60_000, 120_000, 180_000]) {
        w.at(at)
        await w.alarm()
    }
    assert.deepEqual(w.spans(), [
        [true, 0, 0],
        [false, 0, 180_000],
    ])
})

test('a loss found after a restart counts from the last heartbeat', async (t) => {
    const w = setup(t)
    await w.alarm()
    w.at(60_000)
    await w.alarm()
    w.restart()
    // Lost at 65 s without an event.
    w.at(65_000)
    w.focused = false
    w.at(120_000)
    await w.alarm()
    assert.deepEqual(w.spans(), [
        [true, 0, 60_000],
        [false, 60_000, 120_000],
    ])
})

test('focus that came back while a sample waited does not count it as focused', async (t) => {
    const w = await startBackground(t)
    let release
    w.sending = () =>
        new Promise((resolve) => {
            w.sending = undefined
            release = resolve
        })
    w.at(60_000)
    const alarm = w.api.alarms.onAlarm.emit({ name: 'heartbeat' })
    await flush()
    // Lost at 62 s without an event; a title update then waits for the server.
    w.at(62_000)
    w.focused = false
    w.at(66_000)
    w.tab.title = 'new'
    const update = w.api.tabs.onUpdated.emit(1, { title: 'new' }, w.tab)
    await flush()
    w.at(68_000)
    w.focused = true
    await w.api.windows.onFocusChanged.emit(1)
    await settle(t)
    release()
    await Promise.all([alarm, update])
    await flush()
    assert.deepEqual(w.spans(), [
        [true, 0, 60_000],
        [false, 60_000, 68_199],
        [true, 68_200, 68_200],
    ])
})

test('a loss noticed after hours of sleep does not cover the sleep', async (t) => {
    const w = await startBackground(t)
    w.at(5_000)
    await keepAlive(w)
    w.at(3_600_000)
    w.focused = false
    await keepAlive(w)
    assert.deepEqual(w.spans(), [
        [true, 0, 4_999],
        [false, 5_000, 5_000],
        [false, 3_600_000, 3_600_000],
    ])
})

// Focus is seen at 5 s, lost at 7 s, and a tab event comes before the next check.
async function loseFocusBeforeTabEvent(t) {
    const w = await startBackground(t)
    w.at(5_000)
    await keepAlive(w)
    w.at(7_000)
    w.focused = false
    w.at(8_000)
    return w
}

async function activate(w, id) {
    w.tab = w.page(id)
    await w.api.tabs.onActivated.emit({ tabId: id })
    await flush()
}

for (const [kind, change] of [
    [
        'title update',
        async (w) => {
            w.tab.title = 'new'
            await w.api.tabs.onUpdated.emit(1, { title: 'new' }, w.tab)
            await flush()
        },
    ],
    ['tab activation', (w) => activate(w, 2)],
]) {
    test(`a loss found by a ${kind} counts from when focus was last seen`, async (t) => {
        const w = await loseFocusBeforeTabEvent(t)
        await change(w)
        assert.deepEqual(w.spans(), [
            [true, 0, 4_999],
            [false, 5_000, 8_000],
        ])
    })
}

test('a loss found on an excluded page closes the event where focus was last seen', async (t) => {
    const w = await loseFocusBeforeTabEvent(t)
    w.state.captureExclusions = { hostnames: ['2.test'], urlPrefixes: [] }
    await activate(w, 2)
    assert.deepEqual(w.spans(), [[true, 0, 4_999]])
})

test('a loss on an excluded page leaves an event of one heartbeat alone', async (t) => {
    const w = await startBackground(t)
    w.state.captureExclusions = { hostnames: ['2.test'], urlPrefixes: [] }
    w.at(3_000)
    w.focused = false
    await activate(w, 2)
    assert.deepEqual(w.spans(), [[true, 0, 0]])
})

test('the offscreen document gets each change of focus recorded within 5 s', async (t) => {
    const w = await startBackground(t)
    loadModule(
        'src/offscreen.ts',
        {
            'webextension-polyfill': {
                __esModule: true,
                default: {
                    runtime: {
                        sendMessage: (message) =>
                            w.api.runtime.onMessage.emit(message),
                    },
                },
            },
        },
        { setInterval },
    )
    await flush()
    for (const focused of [false, true]) {
        t.mock.timers.tick(1)
        w.focused = focused
        t.mock.timers.tick(5_000)
        await flush()
        assert.equal(w.sends.at(-1).data.focused, focused)
    }
})

test('checks that overlap while the server is slow send a change once', async (t) => {
    const w = await startBackground(t)
    let release
    w.sending = () =>
        new Promise((resolve) => {
            w.sending = undefined
            release = resolve
        })
    w.at(60_000)
    const alarm = w.api.alarms.onAlarm.emit({ name: 'heartbeat' })
    await flush()
    w.focused = false
    for (const at of [65_000, 70_000, 75_000]) {
        w.at(at)
        await keepAlive(w)
    }
    release()
    await alarm
    await flush()
    // Startup, the alarm, then the new event, which is sent again to reach the
    // present. The old one already ends where focus was last seen.
    assert.deepEqual(
        w.sends.map(({ data }) => data.focused),
        [true, true, false, false],
    )
})

for (const [when, options, change] of [
    ['the focus is as recorded', {}, () => {}],
    ['only the title has changed', {}, (w) => (w.tab.title = 'tick')],
    [
        'the recorded event says nothing about focus',
        {},
        (w) => delete w.state.heartbeatData.focused,
    ],
    ['there is no windows API', { windows: false }, () => {}],
    [
        'asking for the window fails',
        {},
        (w) => {
            w.api.windows.getLastFocused = async () => {
                throw new Error('No current window')
            }
        },
    ],
    [
        'tracking is paused',
        {},
        (w) => {
            w.state.enabled = false
            w.focused = false
        },
    ],
]) {
    test(`a keep-alive sends nothing when ${when}`, async (t) => {
        const w = await startBackground(t, options)
        change(w)
        const { writes } = w
        w.at(20_000)
        await keepAlive(w)
        assert.equal(w.sends.length, 1)
        assert.equal(w.writes, writes)
    })
}
