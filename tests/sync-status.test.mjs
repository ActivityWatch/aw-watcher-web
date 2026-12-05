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
const browser = {
  storage: {
    local: {
      async get(keys) {
        const out = {}
        for (const k of [].concat(keys)) if (k in store) out[k] = store[k]
        return out
      },
      async set(obj) { Object.assign(store, obj) },
      onChanged: { addListener() {}, removeListener() {} },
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

beforeEach(() => {
    for (const k of Object.keys(stub.store)) delete stub.store[k]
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
