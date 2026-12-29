// A server that refuses the extension (401: API key, 403: origin) must not
// leave the popup saying "Connected" while the refused heartbeat is retried.
//
// Runs the real client.ts, storage.ts, aw-client and p-retry against a fake
// fetch().
//
// Run with: node --test tests/refused.test.mjs
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
// Inside the repository, so that aw-client and p-retry resolve.
await mkdir(join(ROOT, 'node_modules/.cache'), { recursive: true })
const dir = await mkdtemp(join(ROOT, 'node_modules/.cache/refused-'))
after(() => rm(dir, { recursive: true, force: true }))

await writeFile(
    join(dir, 'stub-browser.mjs'),
    `
export const store = { browserName: 'chrome', hostname: 'pc' }
export const notifications = []
export default {
  storage: { local: {
    async get(keys) {
      const out = {}
      for (const k of [].concat(keys)) if (k in store) out[k] = store[k]
      return out
    },
    async set(obj) { Object.assign(store, obj) },
  } },
  notifications: { create: (n) => notifications.push(n) },
  runtime: { getURL: (path) => path },
}
`,
)
await writeFile(join(dir, 'config.mjs'), 'export default {}\n')
await mkdir(join(dir, 'background'))
for (const file of [
    'i18n',
    'storage',
    'background/browserFork',
    'background/client',
    'background/helpers',
    'background/serverUrl',
]) {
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
        join(dir, `${file}.mjs`),
        outputText
            .replace(/from '(\.[^']*)'/g, "from '$1.mjs'")
            .replace(
                "from 'webextension-polyfill'",
                `from '${file.includes('/') ? '../' : './'}stub-browser.mjs'`,
            ),
    )
}
const load = (file) => import(pathToFileURL(join(dir, file)).href)
const stub = await load('stub-browser.mjs')
const storage = await load('storage.mjs')
const client = await load('background/client.mjs')

const send = () =>
    client.sendHeartbeat(
        client.getClient(),
        'aw-watcher-web-chrome_pc',
        new Date(),
        { url: 'https://a.test/', title: 'A' },
        80,
    )

for (const status of [401, 403]) {
    test(`a ${status} is stored at once, and allowed again is Connected`, async (t) => {
        let answer = status
        const requests = []
        t.mock.method(globalThis, 'fetch', async (url) => {
            requests.push(new URL(url).pathname)
            return answer === 200
                ? Response.json({
                      timestamp: new Date().toISOString(),
                      duration: 0,
                      data: {},
                  })
                : Response.json({ message: 'no' }, { status: answer })
        })
        t.mock.method(console, 'error', () => {})
        stub.notifications.length = 0
        await storage.setSyncStatus(true)

        await send()
        assert.equal(requests.length, 1, 'a refusal is not asked again')
        assert.equal((await storage.getSyncStatus()).success, false)
        assert.equal(await storage.getSyncErrorStatus(), status)
        assert.match(stub.notifications[0].message, /refused this extension/)

        answer = 200
        await send()
        assert.equal((await storage.getSyncStatus()).success, true)
    })
}
