// Regression tests for sendHeartbeat when browser.notifications is absent
// (e.g. Safari web extensions, where MDN browser-compat-data lists
// notifications as unsupported). The real src/background/client.ts and
// src/background/helpers.ts are transpiled with TypeScript into a temporary
// directory and run unmodified; only webextension-polyfill, storage, config,
// aw-client and p-retry are replaced with in-memory stubs.
//
// Run with: node --test tests/notifications-missing.test.mjs
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const SRC_DIR = fileURLToPath(new URL('../src/background/', import.meta.url))

// No `notifications` key by default: this mirrors a browser that does not
// implement the API. webextension-polyfill passes a native `browser` global
// through unchanged, so nothing would fill it in.
const STUB_BROWSER = `
const browser = {
  runtime: { getURL: (path) => path },
}
export default browser
`

const STUB_STORAGE = `
export const state = {
  hostname: 'host',
  syncStatus: { success: undefined },
  syncWrites: [],
  writes: [],
  browserName: 'safari',
  browserNameUserSelected: false,
}
export const getApiKey = async () => undefined
export const addSharedBucketSighting = async () => ({ firstWarning: false })
export const getServerPort = async () => undefined
export const getHostname = async () => state.hostname
export const getSyncStatus = async () => ({ ...state.syncStatus })
export const setSyncErrorStatus = (status) => {
  state.writes.push(['error', status])
  return Promise.resolve()
}
export const setSyncStatus = (success) => {
  state.syncWrites.push(success)
  state.writes.push(['success', success])
  state.syncStatus = { success, date: new Date().toISOString() }
  return Promise.resolve()
}
export const getBrowserName = async () => state.browserName
export const getBrowserNameUserSelected = async () => state.browserNameUserSelected
export const setBrowserName = async (name) => {
  state.browserName = name
}
`

const STUB_CONFIG = `
export default { isDevelopment: false, heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 } }
`

const STUB_AW_CLIENT = `
export class FetchError extends Error {
  constructor(status) {
    super('HTTP ' + status)
    this.response = { status, json: async () => ({ message: 'refused' }) }
  }
}
export class AWClient {}
`

// Same attempt/onFailedAttempt semantics as p-retry, without backoff delays.
const STUB_P_RETRY = `
export default async function retry(fn, opts = {}) {
  const retries = opts.retries ?? 10
  let lastError
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      return await fn(attempt)
    } catch (error) {
      lastError = error
      error.attemptNumber = attempt
      error.retriesLeft = retries + 1 - attempt
      if (opts.onFailedAttempt) await opts.onFailedAttempt(error)
    }
  }
  throw lastError
}
`

const MODULE_MAP = {
    'webextension-polyfill': './stub-browser.mjs',
    'aw-client': './stub-aw-client.mjs',
    'p-retry': './stub-p-retry.mjs',
    '../config': './stub-config.mjs',
    '../i18n': './i18n.mjs',
    '../storage': './stub-storage.mjs',
    './browserFork': './browserFork.mjs',
    './helpers': './helpers.mjs',
    './serverUrl': './serverUrl.mjs',
}

function transpile(source, fileName) {
    return ts.transpileModule(source, {
        fileName,
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            isolatedModules: true,
        },
    }).outputText
}

function rewriteImports(js) {
    return js.replace(
        /(\bfrom\s+|\bimport\s+)(['"])([^'"]+)\2/g,
        (_, kw, q, spec) => {
            if (!(spec in MODULE_MAP)) {
                throw new Error(`Unmapped import in production code: ${spec}`)
            }
            return `${kw}${q}${MODULE_MAP[spec]}${q}`
        },
    )
}

async function loadFixture() {
    const dir = await mkdtemp(join(tmpdir(), 'aw-notifications-'))
    const cleanup = () => rm(dir, { recursive: true, force: true })
    try {
        const stubs = {
            'stub-browser.mjs': STUB_BROWSER,
            'stub-storage.mjs': STUB_STORAGE,
            'stub-config.mjs': STUB_CONFIG,
            'stub-aw-client.mjs': STUB_AW_CLIENT,
            'stub-p-retry.mjs': STUB_P_RETRY,
        }
        for (const [name, source] of Object.entries(stubs)) {
            await writeFile(join(dir, name), source)
        }
        const i18nSource = await readFile(
            join(SRC_DIR, '..', 'i18n.ts'),
            'utf8',
        )
        await writeFile(join(dir, 'i18n.mjs'), transpile(i18nSource, 'i18n.ts'))
        for (const name of ['browserFork', 'helpers', 'serverUrl', 'client']) {
            const source = await readFile(join(SRC_DIR, `${name}.ts`), 'utf8')
            const js = rewriteImports(transpile(source, `${name}.ts`))
            await writeFile(join(dir, `${name}.mjs`), js)
        }
        const load = (name) => import(pathToFileURL(join(dir, name)).href)
        return {
            cleanup,
            client: await load('client.mjs'),
            browser: (await load('stub-browser.mjs')).default,
            storage: await load('stub-storage.mjs'),
            awClient: await load('stub-aw-client.mjs'),
        }
    } catch (error) {
        await cleanup()
        throw error
    }
}

const fixture = await loadFixture()
const { client, browser, storage } = fixture
after(() => fixture.cleanup())

const okClient = () => ({
    heartbeat: async () => {},
    ensureBucket: async () => {},
})
const failingClient = () => ({
    heartbeat: async () => {
        throw new Error('connection refused')
    },
    ensureBucket: async () => {
        throw new Error('connection refused')
    },
})

function send(awClient) {
    return client.sendHeartbeat(
        awClient,
        'aw-watcher-web-safari_host',
        new Date(),
        { url: 'https://example.com/', title: 'Example' },
        80,
    )
}

let created

beforeEach(() => {
    mock.method(console, 'debug', () => {})
    mock.method(console, 'warn', () => {})
    mock.method(console, 'error', () => {})
    storage.state.syncWrites = []
    storage.state.writes = []
    created = []
    delete browser.notifications
})

afterEach(() => {
    mock.restoreAll()
    delete browser.notifications
})

// Controls: with the API present, both paths behave as intended.

test('control: reconnect with notifications available marks sync as success', async () => {
    browser.notifications = { create: (opts) => created.push(opts) }
    storage.state.syncStatus = { success: false }
    await send(okClient())
    assert.deepEqual(
        created.map(({ title }) => title),
        ['Now connected again'],
    )
    assert.deepEqual(storage.state.syncWrites, [true])
})

test('control: first failure with notifications available resolves', async () => {
    browser.notifications = { create: (opts) => created.push(opts) }
    storage.state.syncStatus = { success: true }
    await assert.doesNotReject(send(failingClient()))
    assert.deepEqual(storage.state.syncWrites, [false])
    assert.deepEqual(
        created.map(({ title }) => title),
        ['Unable to send event to server'],
    )
})

// Defect: browser.notifications undefined.

test('without notifications API: successful heartbeat after a failure marks sync as success', async () => {
    storage.state.syncStatus = { success: false }
    await send(okClient())
    assert.equal(storage.state.syncStatus.success, true)
})

test('without notifications API: failed heartbeat after a success still resolves', async () => {
    storage.state.syncStatus = { success: true }
    await assert.doesNotReject(send(failingClient()))
    assert.equal(storage.state.syncStatus.success, false)
})

// ActivityWatch/aw-watcher-web#287: on a fresh install the stored sync status is
// `undefined`, not `true`. An unreachable server must still be announced once,
// and the later recovery must then be announced too.

test('fresh install: first failed send announces the outage once', async () => {
    browser.notifications = { create: (opts) => created.push(opts) }
    storage.state.syncStatus = { success: undefined }
    await send(failingClient())
    await send(failingClient())
    await send(failingClient())
    assert.deepEqual(
        created.map(({ title }) => title),
        ['Unable to send event to server'],
    )
})

test('fresh install: outage then recovery announces both transitions', async () => {
    browser.notifications = { create: (opts) => created.push(opts) }
    storage.state.syncStatus = { success: undefined }
    await send(failingClient())
    await send(okClient())
    assert.deepEqual(
        created.map(({ title }) => title),
        ['Unable to send event to server', 'Now connected again'],
    )
})

test('fresh install: first successful send is silent', async () => {
    browser.notifications = { create: (opts) => created.push(opts) }
    storage.state.syncStatus = { success: undefined }
    await send(okClient())
    assert.deepEqual(created, [])
})

// ActivityWatch/aw-watcher-web#195: the popup says why it is not connected.
// The failed send records the HTTP status (0 when the server is unreachable)
// before the success flag, which is what the popup listens to.

test('failed send records status 0 for an unreachable server, before the flag', async () => {
    storage.state.syncStatus = { success: true }
    await send(failingClient())
    assert.deepEqual(storage.state.writes, [
        ['error', 0],
        ['success', false],
    ])
})

test('failed send records the HTTP status of a rejected request', async () => {
    const awClient = {
        heartbeat: async () => {
            throw new fixture.awClient.FetchError(403)
        },
        ensureBucket: async () => {
            throw new fixture.awClient.FetchError(403)
        },
    }
    storage.state.syncStatus = { success: false }
    await send(awClient)
    assert.deepEqual(storage.state.writes, [
        ['error', 403],
        ['success', false],
    ])
})
