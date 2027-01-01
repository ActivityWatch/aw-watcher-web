// Vivaldi calls itself Chrome, so its pages went to the Chrome bucket, which
// the dashboard pairs with Chrome's windows: the Browser view stayed empty
// (ActivityWatch/aw-watcher-web#102).
//
// Runs the real helpers.ts, storage.ts and browserFork.ts.
// Run with: node --test tests/detect-vivaldi.test.mjs
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
await mkdir(join(ROOT, 'node_modules/.cache'), { recursive: true })
const dir = await mkdtemp(join(ROOT, 'node_modules/.cache/vivaldi-'))
after(() => rm(dir, { recursive: true, force: true }))

const STUB_BROWSER = `
export const store = {}
export const state = { windows: [] }
export default {
  storage: { local: {
    async get(keys) {
      const out = {}
      for (const k of [].concat(keys)) if (k in store) out[k] = store[k]
      return out
    },
    async set(obj) { Object.assign(store, obj) },
  } },
  windows: { async getAll() {
    if (!state.windows) throw new Error('no windows API')
    return state.windows
  } },
}
`

const CHROME_UA =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
const CHROME_WINDOW = { id: 1, type: 'normal', focused: true }
const VIVALDI_WINDOW = { ...CHROME_WINDOW, vivExtData: '{"ext_id":"94dd"}' }

let count = 0
async function detect(t, { ua = CHROME_UA, windows, stored = {} }) {
    const out = join(dir, String(count++))
    await mkdir(join(out, 'background'), { recursive: true })
    await writeFile(join(out, 'stub-browser.mjs'), STUB_BROWSER)
    for (const file of [
        'storage',
        'capture-exclusions',
        'background/browserFork',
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
                .replace("'punycode.js'", "'punycode.js/punycode.es6.js'"),
        )
    }
    const load = (file) => import(pathToFileURL(join(out, file)).href)
    const stub = await load('stub-browser.mjs')
    Object.assign(stub.store, stored)
    stub.state.windows = windows
    t.mock.getter(globalThis.navigator, 'userAgent', () => ua)
    const { getBrowser } = await load('background/helpers.mjs')
    return {
        name: await getBrowser(),
        stored: stub.store.browserName,
        stub,
        getBrowser,
    }
}

test('a new install in Vivaldi is called vivaldi', async (t) => {
    const r = await detect(t, { windows: [VIVALDI_WINDOW] })
    assert.equal(r.name, 'vivaldi')
    assert.equal(r.stored, 'vivaldi')
})

test('an install that had stored chrome moves to vivaldi', async (t) => {
    const r = await detect(t, {
        windows: [CHROME_WINDOW, VIVALDI_WINDOW],
        stored: { browserName: 'chrome' },
    })
    assert.equal(r.name, 'vivaldi')
    assert.equal(r.stored, 'vivaldi')
})

test('a Vivaldi whose window comes late is found at the next heartbeat', async (t) => {
    const r = await detect(t, { windows: [] })
    assert.equal(r.name, 'chrome')
    r.stub.state.windows = [VIVALDI_WINDOW]
    assert.equal(await r.getBrowser(), 'vivaldi')
})

test('a name chosen in the settings stays', async (t) => {
    const r = await detect(t, {
        windows: [VIVALDI_WINDOW],
        stored: { browserName: 'chrome', browserNameUserSelected: true },
    })
    assert.equal(r.name, 'chrome')
})

test('Chrome stays chrome, also without the windows API', async (t) => {
    for (const windows of [[CHROME_WINDOW], null])
        for (const stored of [{}, { browserName: 'chrome' }])
            assert.equal((await detect(t, { windows, stored })).name, 'chrome')
})

test('Edge is still repaired', async (t) => {
    const r = await detect(t, {
        ua: `${CHROME_UA} Edg/156.0.0.0`,
        windows: [CHROME_WINDOW],
        stored: { browserName: 'chrome' },
    })
    assert.equal(r.name, 'edge')
})
