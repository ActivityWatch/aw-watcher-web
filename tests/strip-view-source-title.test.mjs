import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

// Runs the real heartbeat.ts; returns what tabUpdatedListener sends.
async function record(tabs, { exclusions = {}, strip = false } = {}) {
    const sent = []
    let stored = null
    let current
    const { tabUpdatedListener } = loadModule(
        'src/background/heartbeat.ts',
        {
            'webextension-polyfill': {},
            'aw-client': {},
            './client': {
                getBucketId: async () => 'bucket',
                sendHeartbeat: async (_c, _b, _t, data) =>
                    void sent.push({ url: data.url, title: data.title }),
            },
            '../storage': {
                getCaptureExclusions: async () => ({
                    hostnames: [],
                    urlPrefixes: [],
                    ...exclusions,
                }),
                getStripUrlPath: async () => strip,
                getEnabled: async () => true,
                getHeartbeatData: async () => stored,
                setHeartbeatData: async (data) => void (stored = data),
                getProfileName: async () => undefined,
                getReferrerEnabled: async () => false,
            },
            './helpers': {
                getActiveWindowTab: async () => current,
                getTabs: async () => [current],
                getTabGroup: async () => undefined,
                sanitizeUrl: loadModule('src/background/helpers.ts', {
                    'webextension-polyfill': {},
                    '../storage': {},
                }).sanitizeUrl,
            },
            './urlInTitle': {
                originalTitle: async (_id, _url, title) => title,
            },
        },
        { TextEncoder },
    )
    for (const [url, title, changeInfo = { url }] of tabs) {
        current = { id: 1, active: true, incognito: false, url, title }
        await tabUpdatedListener({})(1, changeInfo, current)
    }
    return sent
}

// Titles as Chromium 161 and Firefox 159 report them for a source view.
const long = `site.test/a/secret${'x'.repeat(5000)}`
const cut = `view-source:${long}`
const cases = [
    {
        name: 'Chromium',
        url: 'view-source:http://site.test/a/secret?q=1',
        title: 'view-source:site.test/a/secret?q=1',
        expected: 'view-source:site.test',
    },
    {
        name: 'Chromium, address longer than a title can be',
        url: `view-source:http://${long}`,
        title: `${cut.slice(0, 2047)}…${cut.slice(-2048)}`,
        expected: 'view-source:site.test',
    },
    {
        name: 'Firefox',
        url: 'view-source:http://site.test/a/secret?q=1',
        title: 'http://site.test/a/secret?q=1',
        expected: 'site.test',
    },
    {
        name: 'Firefox, address with credentials',
        url: 'view-source:http://user:secret@site.test/a',
        title: 'http://user:secret@site.test/a',
        expected: 'site.test',
    },
    {
        name: 'Firefox, front page with credentials',
        url: 'view-source:http://user:secret@site.test/',
        title: 'http://user:secret@site.test/',
        expected: 'site.test',
    },
]
for (const { name, url, title, expected } of cases) {
    test(`"Strip URL path" shortens a view-source: title (${name})`, async () => {
        const [event] = await record([[url, title]], { strip: true })
        assert.deepEqual(event, { url: 'view-source:', title: expected })
    })
}

test('a view-source: title sent again later stays as it was sent', async () => {
    const { url, title } = cases[0]
    const sent = await record(
        [
            [url, title],
            ['http://other.test/', 'Other'],
        ],
        { strip: true },
    )
    assert.deepEqual(
        sent.map((event) => event.title),
        ['view-source:site.test', 'view-source:site.test', 'Other'],
    )
})

test('without "Strip URL path" a view-source: title is left alone', async () => {
    const { url, title } = cases[0]
    const [event] = await record([[url, title]])
    assert.deepEqual(event, { url, title })
})

test('control: the same page without view-source: is shortened', async () => {
    const [event] = await record(
        [['http://site.test/a/secret?q=1', 'site.test/a/secret?q=1']],
        { strip: true },
    )
    assert.deepEqual(event, { url: 'http://site.test/', title: 'site.test' })
})

test('a long page title that starts with the URL keeps its own text', async () => {
    const url = `http://site.test/${'x'.repeat(4070)}`
    const title = `${url.slice('http://'.length)} - report`
    assert.ok(title.length > 4096 - 'view-source:'.length)
    assert.ok(title.length < 4096)
    const [event] = await record([[url, title]], { strip: true })
    assert.equal(event.title, title)
})
