// Regression test for ActivityWatch/aw-watcher-web#288: the popup's
// "Last sync" time must be the last *successful* send, not the last attempt.
// The real src/storage.ts is transpiled into a temporary directory; only
// webextension-polyfill is replaced with an in-memory storage.local stub.
//
// Run with: node --test tests/sync-status.test.mjs
import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const SRC = fileURLToPath(new URL('../src/storage.ts', import.meta.url))

const STUB_BROWSER = `
export const store = {}
export const listeners = new Set()
const browser = {
  storage: {
    local: {
      async get(keys) {
        const out = {}
        for (const k of [].concat(keys)) if (k in store) out[k] = store[k]
        return out
      },
      async set(obj) {
        const changes = {}
        for (const [key, newValue] of Object.entries(obj)) {
          const oldValue = store[key]
          if (oldValue !== newValue) changes[key] = { oldValue, newValue }
        }
        Object.assign(store, obj)
        for (const listener of listeners) listener(changes)
      },
      onChanged: {
        addListener(listener) { listeners.add(listener) },
        removeListener(listener) { listeners.delete(listener) },
      },
    },
  },
}
export default browser
`
const MAP = {
    'webextension-polyfill': './stub-browser.mjs',
    'aw-client': './stub-aw-client.mjs',
}

const dir = await mkdtemp(join(tmpdir(), 'aw-sync-status-'))
after(() => rm(dir, { recursive: true, force: true }))
await writeFile(join(dir, 'stub-browser.mjs'), STUB_BROWSER)
await writeFile(join(dir, 'stub-aw-client.mjs'), 'export {}\n')
const js = ts
    .transpileModule(await readFile(SRC, 'utf8'), {
        fileName: 'storage.ts',
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            isolatedModules: true,
        },
    })
    .outputText.replace(
        /(\bfrom\s+|\bimport\s+)(['"])([^'"]+)\2/g,
        (_, kw, q, s) => {
            if (!(s in MAP)) throw new Error('unmapped import ' + s)
            return `${kw}${q}${MAP[s]}${q}`
        },
    )
await writeFile(join(dir, 'storage.mjs'), js)
const stub = await import(pathToFileURL(join(dir, 'stub-browser.mjs')).href)
const storage = await import(pathToFileURL(join(dir, 'storage.mjs')).href)

const tick = () => new Promise((r) => setTimeout(r, 5))

// Old versions wrote lastSync for failed attempts too. It is not trustworthy
// as a last-success timestamp after upgrading during an outage.
test('legacy failed-attempt timestamps stay unknown until a new success', async () => {
    stub.store.lastSync = '2026-01-01T00:00:00.000Z'
    stub.store.lastSyncSuccess = false
    assert.deepEqual(await storage.getSyncStatus(), {
        success: false,
        date: undefined,
        heartbeat: undefined,
    })
    await storage.setSyncStatus(false)
    assert.equal((await storage.getSyncStatus()).date, undefined)
    await storage.setSyncStatus(true)
    const lastGood = (await storage.getSyncStatus()).date
    assert.ok(lastGood)
    assert.notEqual(lastGood, stub.store.lastSync)
    await storage.setSyncStatus(false)
    assert.equal((await storage.getSyncStatus()).date, lastGood)
})

beforeEach(() => {
    for (const k of Object.keys(stub.store)) delete stub.store[k]
    stub.listeners.clear()
})

test('the popup date watcher follows the new last-success key', async () => {
    const dates = []
    const unsubscribe = storage.watchSyncDate((date) => dates.push(date))
    await storage.setSyncStatus(true)
    const lastGood = (await storage.getSyncStatus()).date
    assert.deepEqual(dates, [lastGood])
    await storage.setSyncStatus(false)
    assert.deepEqual(dates, [lastGood])
    unsubscribe()
    assert.equal(stub.listeners.size, 0)
})

test('a failed send keeps the last successful sync time', async () => {
    await storage.setSyncStatus(true)
    const lastGood = (await storage.getSyncStatus()).date
    assert.ok(lastGood, 'a successful send records a sync time')
    await tick()
    await storage.setSyncStatus(false)
    const status = await storage.getSyncStatus()
    assert.equal(status.success, false)
    assert.equal(status.date, lastGood)
})

test('failures before any success leave "Last sync" unset (never)', async () => {
    await storage.setSyncStatus(false)
    const status = await storage.getSyncStatus()
    assert.equal(status.success, false)
    assert.equal(status.date, undefined)
})

test('a later success advances the sync time', async () => {
    await storage.setSyncStatus(true)
    const first = (await storage.getSyncStatus()).date
    await tick()
    await storage.setSyncStatus(false)
    await storage.setSyncStatus(true)
    const status = await storage.getSyncStatus()
    assert.equal(status.success, true)
    assert.notEqual(status.date, first)
})

// "unreachable" (0) then HTTP 401 leaves lastSyncSuccess false, so no change
// event fires for it: the popup's connection hint must follow the status key.
test('the error-status watcher fires when only the HTTP status changes', async () => {
    await storage.setSyncErrorStatus(0)
    await storage.setSyncStatus(false)
    const successes = []
    const statuses = []
    const stopSuccess = storage.watchSyncSuccess((s) => successes.push(s))
    const stopStatus = storage.watchSyncErrorStatus((s) => statuses.push(s))
    await storage.setSyncErrorStatus(401)
    await storage.setSyncStatus(false)
    assert.deepEqual(successes, [], 'the unchanged flag raises no event')
    assert.deepEqual(statuses, [401])
    stopSuccess()
    stopStatus()
    assert.equal(stub.listeners.size, 0)
})
