import assert from 'node:assert/strict'
import test from 'node:test'
import { event, flush, loadModule } from './load-module.mjs'

// Opens the real popup page code and returns what it hands to its server client.
async function popupClientOptions(stored) {
    const created = []
    class Element {
        style = { setProperty() {}, removeProperty() {} }
        addEventListener() {}
        setAttribute() {}
        removeAttribute() {}
    }
    const elements = new Map()
    const data = { enabled: true, showDomainTime: true, ...stored }
    const pick = (keys) =>
        Object.fromEntries(
            [keys]
                .flat()
                .filter((key) => key in data)
                .map((key) => [key, data[key]]),
        )
    const browser = {
        storage: {
            local: {
                get: async (keys) => pick(keys),
                set: async () => {},
                onChanged: event(),
            },
        },
        tabs: { query: async () => [{ url: 'https://example.com/' }] },
        runtime: { getURL: (path) => path },
    }
    class AWClient {
        constructor(name, options) {
            created.push(options)
        }
        query = async () => [60]
    }
    loadModule(
        'src/popup/main.ts',
        {
            'webextension-polyfill': { __esModule: true, default: browser },
            'aw-client': { AWClient, FetchError: class extends Error {} },
            '../background/client': { getBucketId: async () => 'bucket' },
            '../background/helpers': { getBrowser: async () => 'chrome' },
            './domain-time': {
                buildDomainTimeQuery: () => ({
                    hostname: 'example.com',
                    timeperiods: [],
                    query: [],
                }),
                formatDuration: () => '1m',
            },
        },
        {
            document: {
                getElementById(id) {
                    if (!elements.has(id)) elements.set(id, new Element())
                    return elements.get(id)
                },
            },
            HTMLElement: Element,
            HTMLInputElement: Element,
            HTMLButtonElement: Element,
            HTMLAnchorElement: Element,
        },
    )
    for (let i = 0; i < 20 && created.length === 0; i++) await flush()
    assert.equal(created.length, 1)
    return { url: created[0].baseURL, token: created[0].token }
}

const at = (port) => `http://127.0.0.1:${port}`

test('the popup never sends the stored key to a server found by probing', async () => {
    assert.deepEqual(
        await popupClientOptions({ baseUrl: at(5611), apiKey: 'secret' }),
        { url: at(5611), token: undefined },
    )
})

test('a server found by probing gets no key right after a port was set either', async () => {
    assert.deepEqual(
        await popupClientOptions({
            baseUrl: at(5611),
            serverPort: 5700,
            apiKey: 'secret',
        }),
        { url: at(5611), token: undefined },
    )
})

test('the popup sends the key to the server the settings name', async () => {
    for (const stored of [
        { baseUrl: at(5600) },
        { baseUrl: at(5700), serverPort: 5700 },
        // Set by the user, so it is no longer a guess.
        { baseUrl: at(5611), serverPort: 5611 },
        { serverPort: 5700 }, // opened before the background saved a URL
    ]) {
        assert.deepEqual(
            await popupClientOptions({ ...stored, apiKey: 'secret' }),
            {
                url: stored.baseUrl ?? at(5700),
                token: 'secret',
            },
        )
    }
})
