// Time while tracking is paused must not be recorded on the page that was open
// before the pause (ActivityWatch/aw-watcher-web#342). Real heartbeat.ts and
// storage.ts; the fake server merges heartbeats as aw-core does.
import assert from 'node:assert/strict'
import test from 'node:test'
import { event, loadModule } from './load-module.mjs'

function setup() {
    let now = 0
    class Clock extends Date {
        constructor(...args) {
            if (args.length) super(...args)
            else super(now)
        }
        static now = () => now
    }
    const state = { enabled: true }
    const local = {
        get: async (keys) =>
            Object.fromEntries(
                [keys]
                    .flat()
                    .filter((key) => key in state)
                    .map((key) => [key, state[key]]),
            ),
        set: async (data) => void Object.assign(state, structuredClone(data)),
        onChanged: event(),
    }
    const browser = {
        default: {
            storage: { local },
            tabs: { get: async () => active, query: async () => [active] },
        },
        __esModule: true,
    }
    const page = (id) => ({
        id,
        url: `https://${id}.test/`,
        title: `${id}`,
        active: true,
        incognito: false,
    })
    let active = page(1)
    const events = [] // start and end in seconds
    const hooks = {}
    const sendHeartbeat = async (_client, _bucket, timestamp, data, pulse) => {
        const time = timestamp.getTime() / 1000
        const last = events.at(-1)
        const key = JSON.stringify(data)
        if (last?.key === key && time <= last.end + pulse)
            last.end = Math.max(last.end, time)
        else events.push({ key, url: data.url, start: time, end: time })
        await hooks.sending?.()
    }
    const mocks = { 'webextension-polyfill': browser, 'aw-client': {} }
    const storage = loadModule('src/storage.ts', mocks, { Date: Clock })
    const heartbeat = loadModule(
        'src/background/heartbeat.ts',
        {
            ...mocks,
            '../storage': storage,
            './client': { getBucketId: async () => 'bucket', sendHeartbeat },
            './urlInTitle': {
                originalTitle: async (_id, _url, title) => title,
            },
        },
        { Date: Clock },
    )
    return {
        events,
        hooks,
        at: (seconds) => (now = seconds * 1000),
        // What the popup's Enabled box does.
        setEnabled: storage.setEnabled,
        enabled: storage.getEnabled,
        alarm: () =>
            heartbeat.heartbeatAlarmListener({})({ name: 'heartbeat' }),
        activate: (id) => {
            active = page(id)
            return heartbeat.tabActivatedListener({})({ tabId: id })
        },
        recorded: (from, to) =>
            events.reduce(
                (sum, { start, end }) =>
                    sum +
                    Math.max(0, Math.min(end, to) - Math.max(start, from)),
                0,
            ),
    }
}

test('control: without a pause the minute between two alarms is recorded', async () => {
    const w = setup()
    await w.alarm()
    w.at(60)
    await w.alarm()
    assert.equal(w.recorded(0, 60), 60)
})

for (const changeTab of [false, true]) {
    const name = changeTab ? 'tab changed while paused' : 'same tab'
    test(`time while paused is not recorded (${name})`, async () => {
        const w = setup()
        await w.alarm()
        w.at(5)
        await w.setEnabled(false)
        if (changeTab) {
            w.at(6)
            await w.activate(2)
        }
        w.at(55)
        await w.setEnabled(true)
        w.at(60)
        await w.alarm()
        assert.equal(w.recorded(5, 55), 0, JSON.stringify(w.events))
        w.at(120)
        await w.alarm()
        assert.equal(w.recorded(60, 120), 60, 'tracking goes on after it')
    })
}

test('a pause that starts and ends while a heartbeat is being sent is not recorded', async () => {
    const w = setup()
    w.hooks.sending = async () => {
        w.hooks.sending = undefined
        w.at(5)
        await w.setEnabled(false)
        w.at(55)
        await w.setEnabled(true)
    }
    await w.alarm()
    w.at(60)
    await w.alarm()
    assert.equal(w.recorded(5, 55), 0, JSON.stringify(w.events))
})

test('switching on while already on, as an update does, loses no time', async () => {
    const w = setup()
    await w.alarm()
    w.at(5)
    await w.setEnabled(true)
    w.at(60)
    await w.alarm()
    assert.equal(w.recorded(0, 60), 60, JSON.stringify(w.events))
})

test('tracking goes on when the clock is set back after a pause', async () => {
    const w = setup()
    w.at(10000)
    await w.setEnabled(false)
    await w.setEnabled(true)
    w.at(0)
    await w.alarm()
    w.at(60)
    await w.alarm()
    assert.equal(w.recorded(0, 60), 60, JSON.stringify(w.events))
})

test('a sample queued before a pause still extends the page it followed', async () => {
    const w = setup()
    let queued
    w.hooks.sending = async () => {
        w.hooks.sending = undefined
        // The server is slow: the minute's alarm is taken and queued, then the
        // user pauses and resumes before the first send ends.
        w.at(60)
        queued = w.alarm()
        w.at(65)
        await w.setEnabled(false)
        w.at(85)
        await w.setEnabled(true)
        w.at(90)
    }
    await w.alarm()
    await queued
    assert.equal(w.recorded(0, 60), 60, JSON.stringify(w.events))
})

test('two pauses while a heartbeat is being sent are both kept out', async () => {
    const w = setup()
    let queued
    w.hooks.sending = async () => {
        w.hooks.sending = undefined
        w.at(5)
        await w.setEnabled(false)
        w.at(15)
        await w.setEnabled(true)
        w.at(20)
        queued = w.alarm()
        w.at(25)
        await w.setEnabled(false)
        w.at(35)
        await w.setEnabled(true)
        w.at(40)
    }
    await w.alarm()
    await queued
    assert.equal(w.recorded(5, 15), 0, JSON.stringify(w.events))
})

test('a resume asked right after a pause is not overtaken by it', async () => {
    const w = setup()
    await w.alarm()
    w.at(5)
    // The popup does not wait between the two clicks.
    const pause = w.setEnabled(false)
    const resume = w.setEnabled(true)
    await Promise.all([pause, resume])
    assert.equal(await w.enabled(), true)
})
