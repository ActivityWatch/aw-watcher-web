// Which bucket each heartbeat goes to when browser profiles are named (#291).
// Runs the real heartbeat and client modules with synthetic browser storage.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import { flush, loadModule } from './load-module.mjs'

const navigator = { userAgent: 'Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36' }
const DOM_CLASSES = [
    'HTMLElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLAnchorElement',
]

function setup(state) {
    state = { enabled: true, browserName: 'chrome', ...state }
    const tab = { id: 1, active: true, incognito: false }
    Object.assign(tab, { url: 'https://example.com/', title: 'Example' })
    const sent = []
    const queries = []
    const browser = {
        storage: {
            local: {
                get: async (keys) =>
                    Object.fromEntries(
                        [keys]
                            .flat()
                            .filter((key) => key in state)
                            .map((key) => [key, state[key]]),
                    ),
                set: async (items) => void Object.assign(state, items),
                remove: async (key) => void delete state[key],
                onChanged: { addListener() {} },
            },
            onChanged: { addListener() {} },
        },
        tabs: { query: async () => [tab], get: async () => tab },
        windows: { getLastFocused: async () => ({ id: 1, focused: true }) },
        runtime: { getURL: (path) => path },
    }
    const mocks = {
        'webextension-polyfill': browser,
        'aw-client': {
            AWClient: class {
                query = async (_periods, query) => {
                    queries.push(query.join(' '))
                    return [60]
                }
            },
            FetchError: class extends Error {},
        },
        'p-retry': (fn) => fn(),
    }
    const { getBucketId } = loadModule('src/background/client.ts', mocks, {
        navigator,
    })
    const heartbeat = loadModule('src/background/heartbeat.ts', mocks, {
        TextEncoder,
        navigator,
    })
    const awClient = {
        baseURL: 'http://127.0.0.1:5600',
        heartbeat: async (bucketId, _pulsetime, event) => {
            sent.push([bucketId, event.data.profile])
            return event
        },
    }
    return {
        state,
        tab,
        sent,
        queries,
        getBucketId,
        beat: () => heartbeat.sendInitialHeartbeat(awClient),
        async openPopup() {
            const window = parseHTML(
                readFileSync('src/popup/index.html', 'utf8'),
            )
            const { document } = window
            // linkedom can only read innerText; the popup also sets it.
            Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
                configurable: true,
                set(text) {
                    this.textContent = text
                },
            })
            const classes = DOM_CLASSES.map((name) => [name, window[name]])
            loadModule('src/popup/main.ts', mocks, {
                ...Object.fromEntries(classes),
                document,
                navigator,
            })
            for (let i = 0; i < 50 && !queries.length; i++) await flush()
            await flush()
            return document.getElementById('domain-time').textContent
        },
    }
}

test('without a profile name the bucket id is unchanged', async () => {
    const { sent, beat } = setup({ hostname: 'pc' })
    await beat()
    assert.deepEqual(sent, [['aw-watcher-web-chrome_pc', undefined]])
})

test('a named profile sends to its own bucket', async () => {
    const { sent, beat } = setup({ hostname: 'pc', profileName: 'Work' })
    await beat()
    assert.deepEqual(sent, [['aw-watcher-web-chrome_pc~Work', 'Work']])
})

test('after a rename the old data is closed in the old bucket', async () => {
    const { state, sent, beat } = setup({ hostname: 'pc', profileName: 'Work' })
    await beat()
    state.profileName = 'Home'
    await beat()
    assert.deepEqual(sent, [
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
        ['aw-watcher-web-chrome_pc~Home', 'Home'],
    ])
})

test('named profiles stay apart when the hostname is unknown', async () => {
    const { getBucketId } = setup({})
    assert.equal(await getBucketId(), 'aw-watcher-web-chrome')
    assert.equal(await getBucketId('Work'), 'aw-watcher-web-chrome_~Work')
})

test('any profile name gives a URL-safe id, and different names differ', async () => {
    const { getBucketId } = setup({ hostname: 'pc' })
    assert.equal(
        await getBucketId('Kund Å 1.2'),
        'aw-watcher-web-chrome_pc~Kund Å 1.2',
    )
    const names = ['a/b', 'a?b', 'a#b', 'a%b', 'a"b', 'a\\b', 'a~b', '🏠', '🏢']
    const ids = await Promise.all(names.map((name) => getBucketId(name)))
    assert.equal(new Set(ids).size, names.length)
    for (const id of ids) assert.doesNotMatch(id, /[/?#%"\\]/)
})

test('a named profile never shares a bucket with another hostname', async () => {
    const named = setup({ hostname: 'pc' })
    const otherHost = setup({ hostname: 'pc_Work' })
    const noHost = setup({})
    const ids = await Promise.all([
        named.getBucketId('Work'),
        otherHost.getBucketId(),
        noHost.getBucketId('pc_Work'),
    ])
    assert.equal(new Set(ids).size, 3)
})

test('the settings page refuses a hostname that looks like a named profile', () => {
    const { document } = parseHTML(
        readFileSync('src/settings/index.html', 'utf8'),
    )
    const pattern = document.querySelector('#hostname').getAttribute('pattern')
    // Browsers match the whole value, in the v mode.
    const allowed = new RegExp(`^(?:${pattern})$`, 'v')
    assert.ok(allowed.test('my-pc.local'))
    assert.ok(!allowed.test('pc~Work'))
})

test('moving to an excluded page closes the event in the bucket of the profile', async () => {
    const { tab, sent, beat } = setup({
        hostname: 'pc',
        profileName: 'Work',
        captureExclusions: {
            hostnames: ['private.test'],
            urlPrefixes: [],
        },
    })
    await beat()
    tab.url = 'https://private.test/'
    await beat()
    assert.deepEqual(sent, [
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
    ])
})

test("the popup asks for the time in this profile's bucket", async () => {
    for (const [profileName, bucket] of [
        ['Work', 'aw-watcher-web-chrome_pc~Work'],
        [undefined, 'aw-watcher-web-chrome_pc'],
    ]) {
        const { queries, openPopup } = setup({
            hostname: 'pc',
            showDomainTime: true,
            ...(profileName && { profileName }),
        })
        assert.equal(await openPopup(), 'Today on example.com: 1m')
        assert.equal(queries.length, 1)
        assert.ok(queries[0].includes(`query_bucket("${bucket}")`))
    }
})

test('first heartbeat to a newly created profile bucket does not record a shared-bucket sighting', async () => {
    const now = new Date()
    const previousBeat = new Date(now.getTime() - 5000).toISOString()
    const state = {
        enabled: true,
        browserName: 'chrome',
        hostname: 'pc',
        profileName: 'Work',
        lastSyncSuccess: true,
        lastHeartbeat: previousBeat,
        heartbeatData: {
            url: 'https://example.com/',
            title: 'Example',
            audible: false,
            incognito: false,
            tabCount: 1,
            profile: 'Work',
        },
        heartbeatDataAt: previousBeat,
    }
    const tab = {
        id: 1,
        active: true,
        incognito: false,
        audible: false,
        url: 'https://example.com/',
        title: 'Example',
    }
    const browser = {
        storage: {
            local: {
                get: async (keys) =>
                    Object.fromEntries(
                        [keys]
                            .flat()
                            .filter((key) => key in state)
                            .map((key) => [key, state[key]]),
                    ),
                set: async (items) => void Object.assign(state, items),
                remove: async (key) => void delete state[key],
                onChanged: { addListener() {} },
            },
            onChanged: { addListener() {} },
        },
        tabs: { query: async () => [tab], get: async () => tab },
        windows: { getLastFocused: async () => ({ id: 1, focused: true }) },
        runtime: { getURL: (path) => path },
    }
    const mocks = {
        'webextension-polyfill': browser,
        'aw-client': {
            AWClient: class {},
            FetchError: class extends Error {},
        },
        'p-retry': async (fn, opts) => {
            try {
                return await fn()
            } catch (err) {
                if (opts?.onFailedAttempt) await opts.onFailedAttempt(err)
                return await fn()
            }
        },
    }
    const heartbeat = loadModule('src/background/heartbeat.ts', mocks, {
        TextEncoder,
        navigator,
    })
    const buckets = new Set()
    const awClient = {
        ensureBucket: async (bucketId) => {
            buckets.add(bucketId)
        },
        baseURL: 'http://127.0.0.1:5600',
        heartbeat: async (bucketId, _pulsetime, event) => {
            if (!buckets.has(bucketId)) {
                const err = new Error('Not Found')
                err.response = { status: 404 }
                throw err
            }
            return event
        },
    }
    await heartbeat.sendInitialHeartbeat(awClient)
    assert.ok(buckets.has('aw-watcher-web-chrome_pc~Work'))
    assert.equal(state.sharedBucket, undefined)
})

test('a transient retry failure on an existing bucket still records a shared-bucket sighting', async () => {
    const now = new Date()
    const previousBeat = new Date(now.getTime() - 5000).toISOString()
    const state = {
        enabled: true,
        browserName: 'chrome',
        hostname: 'pc',
        lastSyncSuccess: true,
        lastHeartbeat: previousBeat,
        heartbeatData: {
            url: 'https://example.com/',
            title: 'Example',
            audible: false,
            incognito: false,
            tabCount: 1,
        },
        heartbeatDataAt: previousBeat,
    }
    const tab = {
        id: 1,
        active: true,
        incognito: false,
        audible: false,
        url: 'https://example.com/',
        title: 'Example',
    }
    const browser = {
        storage: {
            local: {
                get: async (keys) =>
                    Object.fromEntries(
                        [keys]
                            .flat()
                            .filter((key) => key in state)
                            .map((key) => [key, state[key]]),
                    ),
                set: async (items) => void Object.assign(state, items),
                remove: async (key) => void delete state[key],
                onChanged: { addListener() {} },
            },
            onChanged: { addListener() {} },
        },
        tabs: { query: async () => [tab], get: async () => tab },
        windows: { getLastFocused: async () => ({ id: 1, focused: true }) },
        runtime: { getURL: (path) => path },
    }
    const mocks = {
        'webextension-polyfill': browser,
        'aw-client': {
            AWClient: class {},
            FetchError: class extends Error {},
        },
        'p-retry': async (fn, opts) => {
            try {
                return await fn()
            } catch (err) {
                if (opts?.onFailedAttempt) await opts.onFailedAttempt(err)
                return await fn()
            }
        },
    }
    const heartbeat = loadModule('src/background/heartbeat.ts', mocks, {
        TextEncoder,
        navigator,
    })
    let attempts = 0
    const awClient = {
        ensureBucket: async () => {},
        baseURL: 'http://127.0.0.1:5600',
        heartbeat: async (_bucketId, _pulsetime, event) => {
            attempts += 1
            if (attempts === 1) throw new Error('ETIMEDOUT')
            return event
        },
    }
    await heartbeat.sendInitialHeartbeat(awClient)
    assert.equal(attempts, 2)
    assert.equal(state.sharedBucket?.seen?.length, 1)
})
