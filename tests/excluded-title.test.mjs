// The title of an excluded page must not be recorded for the page that follows
// it in the same tab (ActivityWatch/aw-watcher-web#345). Browsers report the new
// address of a history.pushState() while the tab still has the old title.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'

const PRIVATE = 'http://site.test/private/doc'
const PUBLIC = 'http://site.test/public'

// Runs the real heartbeat.ts for one tab, unless an update names another.
function setup({
    prefixes = ['http://site.test/private/'],
    strip,
    session,
} = {}) {
    const sent = []
    let stored = null
    let current
    let now = 0
    class Clock extends Date {
        static now = () => now
    }
    const heartbeat = loadModule(
        'src/background/heartbeat.ts',
        {
            'webextension-polyfill': {},
            'aw-client': {},
            './client': {
                getBucketId: async () => 'bucket',
                sendHeartbeat: async (_c, _b, _t, { url, title }) =>
                    void sent.push([url, title]),
            },
            '../storage': {
                getCaptureExclusions: async () => ({
                    hostnames: [],
                    urlPrefixes: prefixes,
                }),
                getStripUrlPath: async () => Boolean(strip),
                getEnabled: async () => true,
                getHeartbeatData: async () => stored,
                setHeartbeatData: async (data) => void (stored = data),
                getProfileName: async () => undefined,
                getReferrerEnabled: async () => false,
            },
            './helpers': {
                getActiveWindowTab: async () => current,
                getTab: async () => current,
                getTabs: async () => [current],
                getTabGroup: async () => undefined,
                sanitizeUrl: loadModule('src/background/helpers.ts', {
                    'webextension-polyfill': {},
                    '../storage': {},
                }).sanitizeUrl,
            },
            './urlInTitle': {
                // The page's own title, without the URL this extension adds.
                originalTitle: async (_id, _url, title) =>
                    title.replace(/ - (http:\/\/)?site\.test\/.*$/, ''),
            },
        },
        { TextEncoder, Date: Clock },
    )
    const client = {}
    return {
        sent,
        restore: () => heartbeat.restoreTabTitles(session),
        wait: (ms) => void (now += ms),
        lookUp: (tab) =>
            void (current = { id: 1, active: true, incognito: false, ...tab }),
        async update(change, { id = 1, active = true, ...tab }) {
            const updated = { id, active, incognito: false, ...tab }
            if (active) current = updated
            await heartbeat.tabUpdatedListener(client)(id, change, updated)
        },
        async activate(tab) {
            current = { id: 1, active: true, incognito: false, ...tab }
            await heartbeat.tabActivatedListener(client)({ tabId: current.id })
        },
        alarm: () =>
            heartbeat.heartbeatAlarmListener(client)({ name: 'heartbeat' }),
        initial: () => heartbeat.sendInitialHeartbeat(client),
        close: (id) => heartbeat.tabRemovedListener(id),
    }
}

// Stands in for browser.storage.session, which outlives the background script.
function sessionStorage() {
    const data = {}
    return {
        data,
        get: async () => structuredClone(data),
        set: async (items) => void Object.assign(data, structuredClone(items)),
        remove: async (key) => void delete data[key],
    }
}

const at = (url, title) => [{ url }, { url, title }]
const titled = (url, title) => [{ title }, { url, title }]
const titles = (sent) => [...new Set(sent.map(([, title]) => title))]

test('a page reached with pushState is recorded without the excluded title', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'SECRET plan'))
    await h.update(...at(PUBLIC, 'SECRET plan'))
    assert.deepEqual(h.sent, [[PUBLIC, 'site.test']])
    await h.update(...titled(PUBLIC, 'Public'))
    assert.deepEqual(h.sent.at(-1), [PUBLIC, 'Public'])
})

test('a page that never sets a title stays recorded without the excluded one', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'SECRET plan'))
    await h.update(...at(PUBLIC, 'SECRET plan'))
    await h.alarm()
    await h.update(...at('http://site.test/other', 'SECRET plan'))
    await h.alarm()
    assert.deepEqual(titles(h.sent), ['site.test'])
    assert.equal(h.sent.at(-1)[0], 'http://site.test/other')
})

test('the title is recognised after it changed on the excluded page', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'Loading'))
    await h.update(...titled(PRIVATE, 'SECRET plan'))
    await h.update(...at(PUBLIC, 'SECRET plan'))
    assert.deepEqual(titles(h.sent), ['site.test'])
})

test('an app with one title for all pages keeps it after an excluded page', async () => {
    const h = setup()
    await h.update(...at(PUBLIC, 'My app'))
    h.wait(1000)
    await h.update(...at(PRIVATE, 'My app'))
    await h.update(...at(PUBLIC, 'My app'))
    assert.deepEqual(titles(h.sent), ['My app'])
})

test('a title set just before the move to an excluded page belongs to that page', async () => {
    const h = setup()
    await h.update(...at(PUBLIC, 'Public'))
    h.wait(5000)
    // The address has not changed yet, so this one can't be told apart.
    await h.update(...titled(PUBLIC, 'SECRET plan'))
    h.sent.length = 0
    h.wait(5)
    await h.update(...at(PRIVATE, 'SECRET plan'))
    h.wait(5000)
    h.sent.length = 0
    await h.update(...at('http://site.test/other', 'SECRET plan'))
    assert.deepEqual(h.sent, [['http://site.test/other', 'site.test']])
})

test('a slow tab lookup does not replace a newer title', async () => {
    const h = setup()
    await h.update(...at(PUBLIC, 'Old'))
    // The alarm reads the tab, but its answer arrives after the page moved.
    h.lookUp({ url: PUBLIC, title: 'Old' })
    const alarm = h.alarm()
    const moved = h.update(...at(PRIVATE, 'SECRET plan'))
    await Promise.all([alarm, moved])
    await h.update(...at('http://site.test/other', 'SECRET plan'))
    assert.deepEqual(h.sent.at(-1), ['http://site.test/other', 'site.test'])
    assert.ok(!titles(h.sent).includes('SECRET plan'))
})

test('a page load reports its own title with the new address', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'SECRET plan'))
    await h.update(...at(PUBLIC, 'Public'))
    assert.deepEqual(h.sent, [[PUBLIC, 'Public']])
})

test('the URL that "Show URL in window title" adds does not make it a new title', async () => {
    for (const added of [PUBLIC, 'site.test/']) {
        const h = setup()
        await h.update(...at(PRIVATE, 'SECRET plan'))
        await h.update(...at(PUBLIC, 'SECRET plan'))
        await h.update(...titled(PUBLIC, `SECRET plan - ${added}`))
        assert.deepEqual(titles(h.sent), ['site.test'])
        await h.update(...titled(PUBLIC, `Public - ${added}`))
        assert.equal(h.sent.at(-1)[1], 'Public')
    }
})

test('nor does an added URL that Chromium cut at 4096 characters', async () => {
    const long = `${PUBLIC}?q=${'a'.repeat(5000)}`
    for (const own of ['SECRET plan', `SECRET ${'b'.repeat(4080)}`]) {
        const h = setup()
        await h.update(...at(PRIVATE, own))
        await h.update(...at(long, own))
        const shown = `${own} - ${long}`.slice(0, 4096)
        await h.update(...titled(long, shown))
        assert.deepEqual(titles(h.sent), ['site.test'])
    }
})

test('nor does an unread counter or an unsaved mark', async () => {
    for (const marked of [
        '(1) SECRET plan',
        '[12+] SECRET plan',
        '* SECRET plan',
        'SECRET plan •',
        'SECRET plan (3)',
    ]) {
        const h = setup()
        await h.update(...at(PRIVATE, 'SECRET plan'))
        await h.update(...at(PUBLIC, 'SECRET plan'))
        await h.update(...titled(PUBLIC, marked))
        assert.deepEqual(titles(h.sent), ['site.test'], marked)
    }
})

test('a longer title that starts with the old one is a new title', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'Docs'))
    await h.update(...at(PUBLIC, 'Docs'))
    await h.update(...titled(PUBLIC, 'Docs - Guide 2'))
    assert.equal(h.sent.at(-1)[1], 'Docs - Guide 2')
})

test('updates that still show the previous URL in the title are not a new title', async () => {
    const h = setup()
    const other = 'http://site.test/other'
    await h.update(...at(PRIVATE, 'SECRET plan'))
    await h.update(...at(PUBLIC, 'SECRET plan'))
    await h.update(...titled(PUBLIC, `SECRET plan - ${PUBLIC}`))
    // Chromium reports the old text more than once after the address changed.
    await h.update(...at(other, `SECRET plan - ${PUBLIC}`))
    await h.update(...titled(other, `SECRET plan - ${PUBLIC}`))
    await h.update(...titled(other, `SECRET plan - ${other}`))
    assert.deepEqual(titles(h.sent), ['site.test'])
})

test('a move in a background tab is noticed before the tab is opened', async () => {
    const h = setup()
    const hidden = { id: 1, active: false }
    await h.update({ url: PRIVATE }, { ...hidden, url: PRIVATE, title: 'A' })
    await h.update({ title: 'B' }, { ...hidden, url: PRIVATE, title: 'B' })
    await h.update({ url: PUBLIC }, { ...hidden, url: PUBLIC, title: 'B' })
    await h.activate({ url: PUBLIC, title: 'B' })
    assert.deepEqual(h.sent, [[PUBLIC, 'site.test']])
})

test('an excluded page that was open when the extension started counts too', async () => {
    const h = setup()
    await h.activate({ url: PRIVATE, title: 'SECRET plan' })
    await h.initial()
    await h.update(...at(PUBLIC, 'SECRET plan'))
    assert.deepEqual(titles(h.sent), ['site.test'])
})

test('tabs do not affect each other, and a closed tab is forgotten', async () => {
    const h = setup()
    await h.update(...at(PRIVATE, 'Same'))
    await h.update({ url: PUBLIC }, { id: 2, url: PUBLIC, title: 'Same' })
    assert.deepEqual(h.sent, [[PUBLIC, 'Same']])
    h.close(1)
    await h.update(...at(PUBLIC, 'Same'))
    assert.deepEqual(titles(h.sent), ['Same'])
})

test('without an exclusion the title is recorded as the browser reports it', async () => {
    const h = setup({ prefixes: [] })
    await h.update(...at(PRIVATE, 'Plan'))
    await h.update(...at(PUBLIC, 'Plan'))
    assert.deepEqual(titles(h.sent), ['Plan'])
})

test('the excluded title is recognised after the background script restarted', async () => {
    const session = sessionStorage()
    const before = setup({ session })
    await before.restore()
    await before.update(...at(PRIVATE, 'SECRET plan'))
    // The move itself starts the script again: its first event.
    const after = setup({ session })
    await after.restore()
    await after.update(...at(PUBLIC, 'SECRET plan'))
    assert.deepEqual(after.sent, [[PUBLIC, 'site.test']])
    await after.update(...titled(PUBLIC, 'Public'))
    assert.deepEqual(after.sent.at(-1), [PUBLIC, 'Public'])
})

test('a restart keeps the titles of allowed pages, and closed tabs are not stored', async () => {
    const session = sessionStorage()
    const before = setup({ session })
    await before.restore()
    await before.update(...at(PUBLIC, 'My app'))
    await before.update({ url: PRIVATE }, { id: 2, url: PRIVATE, title: 'S' })
    before.close(2)
    assert.deepEqual(Object.keys(session.data), ['tabTitle:1'])
    const after = setup({ session })
    await after.restore()
    after.wait(1000)
    await after.update(...at(PRIVATE, 'My app'))
    await after.update(...at(PUBLIC, 'My app'))
    assert.deepEqual(titles(after.sent), ['My app'])
})

test('session storage that is missing or fails does not stop recording', async () => {
    const fail = async () => {
        throw new Error('quota')
    }
    for (const session of [undefined, { get: fail, set: fail, remove: fail }]) {
        const h = setup({ session })
        await h.restore()
        await h.update(...at(PRIVATE, 'SECRET plan'))
        await h.update(...at(PUBLIC, 'SECRET plan'))
        h.close(1)
        assert.deepEqual(h.sent, [[PUBLIC, 'site.test']])
    }
})
