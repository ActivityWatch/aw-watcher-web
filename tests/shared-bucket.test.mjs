// Two browser profiles that write to the same bucket keep each other's
// heartbeats from merging, so both record about 0 s. The extension has to
// notice that and say so (ActivityWatch/aw-watcher-web#205, #291).
//
// Runs the real heartbeat.ts, client.ts, helpers.ts and
// storage.ts for each profile, against an in-memory bucket that merges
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
    await writeFile(
        join(out, 'aw-client.mjs'),
        'export class FetchError {}\nexport class AWClient {}\n',
    )
    for (const file of [
        'storage',
        'background/browserFork',
        'background/client',
        'background/heartbeat',
        'background/helpers',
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
                .replace("from 'aw-client'", `from '${up}aw-client.mjs'`),
        )
    }
    const load = (file) => import(pathToFileURL(join(out, file)).href)
    return {
        stub: await load('stub-browser.mjs'),
        storage: await load('storage.mjs'),
        heartbeat: await load('background/heartbeat.mjs'),
    }
}

function fakeServer() {
    const events = []
    return {
        events,
        async heartbeat(_bucket, pulsetime, { data, timestamp }) {
            const last = events.at(-1)
            const gap =
                last && (timestamp - last.timestamp) / 1000 - last.duration
            if (
                last &&
                gap <= pulsetime &&
                JSON.stringify(last.data) === JSON.stringify(data)
            ) {
                last.duration = Math.max(
                    last.duration,
                    (timestamp - last.timestamp) / 1000,
                )
            } else events.push({ timestamp, data, duration: 0 })
            return { ...events.at(-1) }
        },
    }
}

let run = 0
async function open(t, urls) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
    const server = fakeServer()
    const profiles = []
    for (const url of urls) {
        const p = await profile(`run${run++}`)
        Object.assign(p.stub.page, { url, title: url })
        p.alarm = p.heartbeat.heartbeatAlarmListener(server)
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
