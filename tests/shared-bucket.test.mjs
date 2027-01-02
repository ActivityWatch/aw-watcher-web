// Two browser profiles that write to the same bucket keep each other's
// heartbeats from merging, so both record about 0 s. The extension has to
// notice that and say so (ActivityWatch/aw-watcher-web#205, #291).
//
// Runs the real heartbeat.ts, client.ts, helpers.ts, storage.ts and aw-client
// for each profile, against an in-memory bucket behind fetch() that merges
// heartbeats the way aw-server does.
//
// Run with: node --test tests/shared-bucket.test.mjs
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
// Inside the repository, so that p-retry and deep-equal resolve.
await mkdir(join(ROOT, 'node_modules/.cache'), { recursive: true })
const dir = await mkdtemp(join(ROOT, 'node_modules/.cache/shared-bucket-'))
after(() => rm(dir, { recursive: true, force: true }))

const STUB_BROWSER = `
export const store = { enabled: true, browserName: 'chrome', hostname: 'pc' }
export const notifications = []
export const page = { id: 1, url: 'https://a.test/', title: 'A', incognito: false }
export const window = { focused: true }
export default {
  storage: { local: {
    async get(keys) {
      const out = {}
      for (const k of [].concat(keys)) if (k in store) out[k] = store[k]
      return out
    },
    async set(obj) { Object.assign(store, obj) },
  } },
  tabs: { async query() { return [page] } },
  notifications: { create: (n) => notifications.push(n) },
  windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => window },
  runtime: { getURL: (path) => path },
}
`

async function profile(name) {
    const out = join(dir, name)
    await mkdir(join(out, 'background'), { recursive: true })
    await writeFile(join(out, 'stub-browser.mjs'), STUB_BROWSER)
    await writeFile(
        join(out, 'config.mjs'),
        "export default { heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 } }\n",
    )
    // One attempt instead of four, so that an outage doesn't take seconds.
    await writeFile(
        join(out, 'p-retry.mjs'),
        'export default (attempt) => attempt()\n',
    )
    await writeFile(
        join(out, 'background', 'urlInTitle.mjs'),
        'export const originalTitle = async (_id, _url, title) => title\n',
    )
    for (const file of [
        'capture-exclusions',
        'urlInTitle',
        'storage',
        'background/browserFork',
        'background/client',
        'background/heartbeat',
        'background/helpers',
        'background/serverUrl',
    ]) {
        const up = file.includes('/') ? '../' : './'
        const { outputText } = ts.transpileModule(
            await readFile(join(ROOT, 'src', `${file}.ts`), 'utf8'),
            {
                compilerOptions: {
                    target: ts.ScriptTarget.ES2022,
                    module: ts.ModuleKind.ESNext,
                },
            },
        )
        await writeFile(
            join(out, `${file}.mjs`),
            outputText
                .replace(/from '(\.[^']*)'/g, "from '$1.mjs'")
                .replace(
                    "from 'webextension-polyfill'",
                    `from '${up}stub-browser.mjs'`,
                )
                .replace("from 'p-retry'", `from '${up}p-retry.mjs'`)
                // The CommonJS build has no named exports.
                .replace("'punycode.js'", "'punycode.js/punycode.es6.js'"),
        )
    }
    const load = (file) => import(pathToFileURL(join(out, file)).href)
    return {
        stub: await load('stub-browser.mjs'),
        storage: await load('storage.mjs'),
        client: await load('background/client.mjs'),
        heartbeat: await load('background/heartbeat.mjs'),
    }
}

function fakeServer(t) {
    const server = { events: [], down: false, answersAfter: 0 }
    t.mock.method(globalThis, 'fetch', async (url, { body }) => {
        if (server.down) return new Response('', { status: 503 })
        const { events } = server
        const { pathname, searchParams } = new URL(url)
        assert.match(pathname, /^\/api\/0\/buckets\/[^/]+\/heartbeat$/)
        const pulsetime = Number(searchParams.get('pulsetime'))
        const { data, timestamp } = JSON.parse(body)
        const last = events.at(-1)
        const sinceStart =
            last && (Date.parse(timestamp) - Date.parse(last.timestamp)) / 1000
        if (
            last &&
            sinceStart - last.duration <= pulsetime &&
            JSON.stringify(last.data) === JSON.stringify(data)
        ) {
            last.duration = Math.max(last.duration, sinceStart)
        } else events.push({ timestamp, data, duration: 0 })
        t.mock.timers.tick(server.answersAfter)
        return Response.json(events.at(-1))
    })
    return server
}

let run = 0
async function open(t, urls, apis = ['Date']) {
    t.mock.timers.enable({ apis, now: Date.UTC(2026, 0, 1) })
    const server = fakeServer(t)
    const profiles = []
    for (const url of urls) {
        const p = await profile(`run${run++}`)
        Object.assign(p.stub.page, { url, title: url })
        p.alarm = p.heartbeat.heartbeatAlarmListener(p.client.getClient())
        p.warns = async () =>
            p.storage.isSharedBucketActive(
                await p.storage.getSharedBucket(),
                new Date(),
            )
        profiles.push(p)
    }
    // One minute: every open profile's alarm fires once, 20 s apart.
    const minute = async (open = profiles) => {
        for (const p of profiles) {
            if (open.includes(p)) await p.alarm({ name: 'heartbeat' })
            t.mock.timers.tick(20_000)
        }
        t.mock.timers.tick(60_000 - 20_000 * profiles.length)
    }
    return { server, profiles, minute }
}

test('heartbeats go to the port from the settings', async (t) => {
    const { profiles } = await open(t, ['https://a.test/'])
    const [{ client, stub }] = profiles
    stub.store.serverPort = 5700
    const aw = client.getClient()
    await client.loadClientSettings(aw)
    await client.sendHeartbeat(aw, 'bucket', new Date(), {}, 60)
    const ports = fetch.mock.calls.map((c) => new URL(c.arguments[0]).port)
    assert.deepEqual(ports, ['5700'])
})

test('a profile on its own never warns', async (t) => {
    const { server, profiles, minute } = await open(t, ['https://a.test/'])
    for (let i = 0; i < 10; i++) await minute()
    assert.equal(server.events[0].duration, 540)
    assert.equal(await profiles[0].warns(), false)
    assert.deepEqual(profiles[0].stub.notifications, [])
})

test('two profiles in one bucket are both warned, once', async (t) => {
    const { server, profiles, minute } = await open(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    for (let i = 0; i < 10; i++) await minute()
    assert.ok(server.events.every((e) => e.duration === 0))
    for (const p of profiles) {
        assert.equal(await p.warns(), true)
        assert.equal(p.stub.notifications.length, 1)
    }
})

test('the warning goes away once the other profile stops', async (t) => {
    const { profiles, minute } = await open(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a] = profiles
    for (let i = 0; i < 5; i++) await minute()
    assert.equal(await a.warns(), true)
    for (let i = 0; i < 11; i++) await minute([a])
    assert.equal(await a.warns(), false)
})

test('changing from one profile to the other does not warn', async (t) => {
    const { profiles, minute } = await open(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    for (let i = 0; i < 5; i++) await minute([a])
    await minute([a, b])
    for (let i = 0; i < 5; i++) await minute([b])
    for (let i = 0; i < 5; i++) await minute([a])
    for (const p of profiles) {
        assert.equal(await p.warns(), false)
        assert.deepEqual(p.stub.notifications, [])
    }
})

test('an overlap now and then does not add up to a warning', async (t) => {
    const { profiles, minute } = await open(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    for (let i = 0; i < 6; i++) {
        await minute([a, b])
        for (let j = 0; j < 8; j++) await minute([a])
    }
    assert.equal(await a.warns(), false)
    assert.deepEqual(a.stub.notifications, [])
})

test('a failed heartbeat before a tab change is not another profile', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/'])
    const [a] = profiles
    const visit = async (url) => {
        Object.assign(a.stub.page, { url, title: url })
        await a.alarm({ name: 'heartbeat' })
        t.mock.timers.tick(15_000)
    }
    for (let i = 0; i < 5; i++) {
        await visit(`https://a.test/${i}`)
        server.down = true
        await visit(`https://b.test/${i}`)
        server.down = false
        await visit(`https://c.test/${i}`)
    }
    assert.equal(await a.warns(), false)
    assert.equal(await a.storage.getSharedBucket(), undefined)
})

test('a page that changes twice within a millisecond is not another profile', async (t) => {
    const { profiles } = await open(t, ['https://a.test/'])
    const [a] = profiles
    for (let i = 0; i < 5; i++) {
        // A single-page site: the address first, its title right after.
        a.stub.page.url = `https://a.test/${i}`
        await a.alarm({ name: 'heartbeat' })
        a.stub.page.title = `Page ${i}`
        await a.alarm({ name: 'heartbeat' })
        t.mock.timers.tick(5000)
    }
    assert.equal(await a.warns(), false)
    assert.equal(await a.storage.getSharedBucket(), undefined)
})

test('the first page after an excluded page is not another profile', async (t) => {
    const { profiles } = await open(t, ['https://a.test/'])
    const [a] = profiles
    a.stub.store.captureExclusions = {
        hostnames: ['private.test'],
        urlPrefixes: [],
    }
    const visit = async (url) => {
        Object.assign(a.stub.page, { url, title: url })
        await a.alarm({ name: 'heartbeat' })
        t.mock.timers.tick(15_000)
    }
    for (let i = 0; i < 5; i++) {
        await visit(`https://a.test/${i}`)
        await visit(`https://private.test/${i}`)
        await visit(`https://a.test/${i}`)
        await visit(`https://a.test/${i}`)
    }
    assert.equal(await a.warns(), false)
    assert.equal(await a.storage.getSharedBucket(), undefined)
    assert.deepEqual(a.stub.notifications, [])
})

test('a setting that changes the recorded page is not another profile', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/page'])
    const [a] = profiles
    const { page, store } = a.stub
    page.title = 'A'
    const beat = async () => {
        await a.alarm({ name: 'heartbeat' })
        t.mock.timers.tick(15_000)
    }
    for (let i = 0; i < 5; i++) {
        // The same page, now recorded without its path.
        store.stripUrlPath = false
        await beat()
        store.stripUrlPath = true
        await beat()
        // And another page, right after the setting changed.
        store.stripUrlPath = false
        await beat()
        store.stripUrlPath = true
        page.title = `A ${i}`
        await beat()
    }
    assert.ok(server.events.length > 10)
    assert.equal(await a.warns(), false)
    assert.equal(await a.storage.getSharedBucket(), undefined)
    assert.deepEqual(a.stub.notifications, [])
})

test('an alarm that comes 30 seconds late leaves no gap', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/film'])
    const [a] = profiles
    await a.alarm({ name: 'heartbeat' })
    for (let i = 0; i < 5; i++) {
        t.mock.timers.tick(90_000)
        await a.alarm({ name: 'heartbeat' })
    }
    assert.equal(server.events.length, 1)
    assert.equal(server.events[0].duration, 450)
})

test('a slow server is not another profile', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/'])
    const [a] = profiles
    server.answersAfter = 15_000
    // 105 s from one heartbeat to the next, but only 90 s after the answer. The
    // server allows 100 s, so each one rightly starts a new event.
    for (let i = 0; i < 5; i++) {
        await a.alarm({ name: 'heartbeat' })
        t.mock.timers.tick(90_000)
    }
    assert.equal(server.events.length, 5)
    assert.equal(await a.warns(), false)
    assert.equal(await a.storage.getSharedBucket(), undefined)
})

for (const [setter, same, other] of [
    ['setHostname', 'pc', 'pc-work'],
    ['setBrowserName', 'chrome', 'brave'],
]) {
    test(`${setter} to another bucket ends the warning`, async (t) => {
        const { profiles, minute } = await open(t, [
            'https://a.test/',
            'https://b.test/',
        ])
        const [a] = profiles
        for (let i = 0; i < 5; i++) await minute()
        await a.storage[setter](same)
        assert.equal(await a.warns(), true)
        await a.storage[setter](other)
        assert.equal(await a.warns(), false)
        assert.equal((await a.storage.getSharedBucket()).notified, true)
    })
}

// With "Only track when browser is focused" on in both profiles.
async function openFocused(t, urls) {
    const { server, profiles } = await open(t, urls, ['Date', 'setTimeout'])
    for (const p of profiles) {
        p.stub.store.trackOnlyWhenFocused = true
        p.stub.window.focused = false
        p.focusChanged = p.heartbeat.windowFocusChangedListener(
            p.client.getClient(),
        )
    }
    // Let the clock run, with everything that is due happening in order.
    const pass = async (seconds) => {
        for (let i = 0; i < seconds * 5; i++) {
            t.mock.timers.tick(200)
            for (let j = 0; j < 10; j++) await new Promise(setImmediate)
        }
    }
    let front
    // Bring one profile, or another app, to the front and stay for a while.
    const use = async (p, seconds) => {
        if (front) {
            front.stub.window.focused = false
            front.focusChanged(-1)
        }
        front = p
        if (p) {
            p.stub.window.focused = true
            p.focusChanged(1)
        }
        for (; seconds >= 60; seconds -= 60) {
            await pass(30)
            for (const each of profiles) each.alarm({ name: 'heartbeat' })
            await pass(30)
        }
        await pass(seconds)
    }
    const recorded = () =>
        server.events.map((e) => [e.data.url, Math.round(e.duration)])
    return { server, profiles, use, pass, recorded }
}

test('two profiles that only track when focused both get their time', async (t) => {
    const { profiles, use, recorded } = await openFocused(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    await use(a, 600)
    await use(b, 420)
    await use(null, 300)
    await use(a, 60)
    await use(null, 60)
    assert.deepEqual(recorded(), [
        ['https://a.test/', 600],
        ['https://b.test/', 420],
        ['https://a.test/', 60],
    ])
    for (const p of profiles) {
        assert.equal(await p.warns(), false)
        assert.deepEqual(p.stub.notifications, [])
    }
})

test('a visit counts even if the server only answers after it ended', async (t) => {
    const { profiles, use, pass, recorded } = await openFocused(t, [
        'https://a.test/',
    ])
    const [a] = profiles
    const answer = globalThis.fetch
    let release
    const held = new Promise((resolve) => (release = resolve))
    await use(a, 60)
    globalThis.fetch = async (...args) => (await held, answer(...args))
    await use(null, 100)
    await use(a, 40)
    await use(null, 100)
    release()
    await pass(5)
    globalThis.fetch = answer
    assert.deepEqual(recorded(), [
        ['https://a.test/', 60],
        ['https://a.test/', 40],
    ])
})

test('a slow last heartbeat still counts, and so does the next profile', async (t) => {
    const { profiles, use, recorded } = await openFocused(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    await use(a, 50)
    const answer = globalThis.fetch
    let first = true
    globalThis.fetch = async (...args) => {
        if (first) {
            first = false
            await new Promise((resolve) => setTimeout(resolve, 2000))
        }
        return answer(...args)
    }
    await use(b, 40)
    await use(null, 10)
    globalThis.fetch = answer
    assert.deepEqual(recorded(), [
        ['https://a.test/', 50],
        ['https://b.test/', 40],
    ])
})

test('a page left over from the last session is not recorded again', async (t) => {
    const { profiles, use, recorded } = await openFocused(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    // Profile b was quit while it had focus, an hour ago.
    const old = { url: 'https://old.test/', title: 'Old', audible: false }
    await b.storage.setHeartbeatData(
        { ...old, incognito: false, tabCount: 1 },
        new Date(Date.now() - 3_600_000),
    )
    await use(a, 50)
    const answer = globalThis.fetch
    let first = true
    globalThis.fetch = async (...args) => {
        if (first) {
            first = false
            await new Promise((resolve) => setTimeout(resolve, 2000))
        }
        return answer(...args)
    }
    await use(b, 40)
    await use(null, 10)
    globalThis.fetch = answer
    assert.deepEqual(recorded(), [
        ['https://a.test/', 50],
        ['https://b.test/', 40],
    ])
})

test('focus lost long after the last heartbeat records nothing', async (t) => {
    const { profiles, use, pass, recorded } = await openFocused(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    // Profile b was quit while it had focus, an hour ago. It is started again
    // behind profile a, and the first it hears of is another focus loss.
    const old = { url: 'https://old.test/', title: 'Old', audible: false }
    await b.storage.setHeartbeatData(
        { ...old, incognito: false, tabCount: 1 },
        new Date(Date.now() - 3_600_000),
    )
    await use(a, 60)
    b.focusChanged(-1)
    await pass(50)
    await use(null, 10)
    assert.deepEqual(recorded(), [['https://a.test/', 110]])
})

test('an alarm that comes 30 seconds late leaves no gap in the focused profile', async (t) => {
    const { profiles, use, pass, recorded } = await openFocused(t, [
        'https://a.test/film',
    ])
    const [a] = profiles
    await use(a, 5)
    for (let i = 0; i < 3; i++) {
        await pass(85)
        a.alarm({ name: 'heartbeat' })
        await pass(5)
    }
    await use(null, 10)
    assert.deepEqual(recorded(), [['https://a.test/film', 275]])
})

test('quick changes between windows do not hold a profile back', async (t) => {
    const { profiles, use, pass, recorded } = await openFocused(t, [
        'https://a.test/',
        'https://b.test/',
    ])
    const [a, b] = profiles
    await use(a, 60)
    // To another window of the same profile and back, then to profile b.
    for (const windowId of [2, 1]) {
        a.focusChanged(-1)
        a.focusChanged(windowId)
        await pass(0.2)
    }
    await use(b, 47)
    await use(null, 10)
    assert.deepEqual(recorded().at(-1), ['https://b.test/', 47])
})

test('losing focus changes nothing while the setting is off', async (t) => {
    const { server, profiles, minute } = await open(t, ['https://a.test/'])
    const [a] = profiles
    const focusChanged = a.heartbeat.windowFocusChangedListener(
        a.client.getClient(),
    )
    await minute()
    a.stub.window.focused = false
    await focusChanged(-1)
    for (let i = 0; i < 5; i++) await minute()
    assert.deepEqual(
        server.events.map((e) => e.duration),
        [300],
    )
})

test('a browser without windows keeps recording (Firefox for Android)', async (t) => {
    const { server, profiles, minute } = await open(t, ['https://a.test/'])
    const [a] = profiles
    a.stub.store.trackOnlyWhenFocused = true
    delete a.stub.default.windows
    const timeouts = t.mock.method(globalThis, 'setTimeout')
    for (let i = 0; i < 3; i++) await minute()
    assert.equal(server.events[0].duration, 120)
    // There is no other profile to wait for.
    const delays = timeouts.mock.calls.map((call) => call.arguments[1])
    assert.ok(!delays.includes(3000), `waited: ${delays}`)
})

test('a failed look at the focus setting leaves no unhandled rejection', async (t) => {
    const { server, profiles, minute } = await open(t, ['https://a.test/'])
    const [a] = profiles
    a.stub.store.enabled = false
    const { local } = a.stub.default.storage
    const get = local.get
    t.mock.method(local, 'get', async (keys) => {
        if ([].concat(keys).includes('trackOnlyWhenFocused'))
            throw new Error('storage failed')
        return get(keys)
    })
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason.message)
    process.on('unhandledRejection', onUnhandled)
    t.after(() => process.off('unhandledRejection', onUnhandled))
    await minute()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    assert.deepEqual(server.events, [])
})

test('a failed look at the focus setting on a focus change leaves no unhandled rejection', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/'])
    const [a] = profiles
    a.stub.store.enabled = false
    const { local } = a.stub.default.storage
    const get = local.get
    t.mock.method(local, 'get', async (keys) => {
        if ([].concat(keys).includes('trackOnlyWhenFocused'))
            throw new Error('storage failed')
        return get(keys)
    })
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason.message)
    process.on('unhandledRejection', onUnhandled)
    t.after(() => process.off('unhandledRejection', onUnhandled))
    const focusChanged = a.heartbeat.windowFocusChangedListener(
        a.client.getClient(),
    )
    await focusChanged(1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    assert.deepEqual(server.events, [])
})

test('a title that changes just after coming back to the browser is recorded', async (t) => {
    const { server, profiles, use, pass } = await openFocused(t, [
        'https://a.test/',
    ])
    const [a] = profiles
    const tabUpdated = a.heartbeat.tabUpdatedListener(a.client.getClient())
    const retitle = async (title, seconds) => {
        a.stub.page.title = title
        tabUpdated(1, { title }, { ...a.stub.page, active: true })
        await pass(seconds)
    }
    const titles = () => server.events.map((e) => e.data.title)
    await use(a, 10)
    await retitle('before leaving', 10)
    await use(null, 20)
    await use(a, 1)
    await retitle('after coming back', 10)
    assert.equal(titles().at(-1), 'after coming back')
    // A title that goes on changing is still held back.
    await retitle('tick', 10)
    assert.equal(titles().at(-1), 'after coming back')
})

test("the user's own dashboard is recorded without its token", async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/'])
    const [{ stub, client, heartbeat }] = profiles
    stub.store.serverPort = 5700
    const aw = client.getClient()
    await client.loadClientSettings(aw)
    const visit = async (url, title) => {
        Object.assign(stub.page, { url, title })
        await heartbeat.heartbeatAlarmListener(aw)({ name: 'heartbeat' })
        t.mock.timers.tick(5000)
    }
    // Until the page has a title, browsers show its address.
    await visit(
        'http://localhost:5700/?token=secret-key#/home',
        'localhost:5700/?token=secret-key#/home',
    )
    await visit('http://localhost:5700/#/home', 'ActivityWatch')
    await visit('http://localhost:5600/?token=other', 'Something else')
    assert.deepEqual(
        server.events.map(({ data }) => [data.url, data.title]),
        [
            ['http://localhost:5700/#/home', 'localhost:5700/#/home'],
            ['http://localhost:5700/#/home', 'ActivityWatch'],
            ['http://localhost:5600/?token=other', 'Something else'],
        ],
    )
    const sent = fetch.mock.calls.map((c) => c.arguments[1].body).join()
    assert.ok(!sent.includes('secret-key'))
})

test('a dashboard tab that only loses its token stays one event', async (t) => {
    const { server, profiles } = await open(t, ['https://a.test/'])
    const [{ stub, client, heartbeat, warns }] = profiles
    const alarm = heartbeat.heartbeatAlarmListener(client.getClient())
    for (const query of ['?token=secret-key', '?token=secret-key', '', '']) {
        const url = `http://127.0.0.1:5600/${query}#/home`
        Object.assign(stub.page, { url, title: 'ActivityWatch' })
        await alarm({ name: 'heartbeat' })
        t.mock.timers.tick(15_000)
    }
    assert.deepEqual(
        server.events.map(({ data, duration }) => [data.url, duration]),
        [['http://127.0.0.1:5600/#/home', 45]],
    )
    assert.equal(await warns(), false)
})
