import assert from 'node:assert/strict'
import test from 'node:test'
import { event, flush, loadModule } from './load-module.mjs'

// The real content script on a page at url.
async function decorate(url, title, { domainOnly = false } = {}) {
    const attributes = new Map()
    const document = {
        title,
        head: {},
        documentElement: {
            getAttribute: (key) => attributes.get(key) ?? null,
            setAttribute: (key, value) => attributes.set(key, value),
            removeAttribute: (key) => attributes.delete(key),
        },
    }
    let changed
    let stored = { urlInTitleDomainOnly: domainOnly }
    const storage = { get: async () => stored, onChanged: event() }
    const location = new URL(url)
    loadModule(
        'src/content/urlInTitle.ts',
        {},
        {
            chrome: {
                runtime: { id: 'x' },
                storage: { local: storage, onChanged: storage.onChanged },
            },
            document,
            location,
            setInterval: () => 0,
            clearInterval() {},
            MutationObserver: class {
                constructor(callback) {
                    changed = callback
                }
                observe() {}
                disconnect() {}
            },
        },
    )
    await flush()
    return {
        document,
        // The page's own title according to the marker that recording uses.
        recorded() {
            const [raw] = attributes.values()
            const written = JSON.parse(raw)
            assert.equal(written.title, document.title)
            return written.title.slice(0, -written.suffix.length)
        },
        set(value) {
            document.title = value
            changed()
        },
        navigate(to) {
            location.href = to
            changed()
        },
        async store(items) {
            stored = { ...stored, ...items }
            const changes = Object.fromEntries(
                Object.entries(items).map(([key, newValue]) => [
                    key,
                    { newValue },
                ]),
            )
            storage.onChanged.emit(changes, 'local')
            await flush()
            // The observer runs again after our own write.
            changed()
        },
    }
}
const url = 'http://site.test/chat?token=abc'

for (const [mode, domainOnly, suffix] of [
    ['full URL', false, ` - ${url}`],
    ['domain only', true, ' - site.test/'],
]) {
    test(`restoring a saved title does not add the URL again (${mode})`, async () => {
        const page = await decorate(url, 'Chat', { domainOnly })
        for (let i = 0; i < 3; i++) {
            const saved = page.document.title
            page.set('New message')
            page.set(saved)
            assert.equal(page.document.title, `Chat${suffix}`)
            assert.equal(page.recorded(), 'Chat')
        }
    })

    test(`text added around our title leaves one URL (${mode})`, async () => {
        for (const [before, after] of [
            ['(1) ', ''],
            ['', '!'],
            ['(', ')'],
            ['', ' updated'],
        ]) {
            const page = await decorate(url, 'Chat', { domainOnly })
            page.set(`${before}${page.document.title}${after}`)
            assert.equal(page.document.title, `${before}Chat${after}${suffix}`)
            assert.equal(page.recorded(), `${before}Chat${after}`)
        }
    })
}

test('an unread count in front of a restored title is kept', async () => {
    const page = await decorate(url, 'Chat')
    const saved = page.document.title
    page.set('New message')
    page.set(`(1) ${saved}`)
    assert.equal(page.document.title, `(1) Chat - ${url}`)
})

test('a title saved at a longer address loses that whole address', async () => {
    const page = await decorate('http://site.test/ab', 'Chat')
    const saved = page.document.title
    page.navigate('http://site.test/a')
    assert.equal(page.document.title, 'Chat - http://site.test/a')
    page.set(saved)
    assert.equal(page.document.title, 'Chat - http://site.test/a')
    page.set(`(1) ${saved}`)
    assert.equal(page.document.title, '(1) Chat - http://site.test/a')
})

test('a title saved before switching to domain only loses the full URL', async () => {
    const page = await decorate(url, 'Chat')
    const saved = page.document.title
    await page.store({ urlInTitleDomainOnly: true })
    page.set('New message')
    page.set(saved)
    assert.equal(page.document.title, 'Chat - site.test/')
})

test('page text that contains an earlier title is kept', async () => {
    const page = await decorate(url, 'a', { domainOnly: true })
    page.set('New message')
    for (const own of ['Data - site.test/ report', 'Data - site.test/']) {
        page.set(own)
        assert.equal(page.recorded(), own)
    }
})

const excluded = {
    captureExclusions: { hostnames: ['site.test'], urlPrefixes: [] },
}
const included = { captureExclusions: { hostnames: [], urlPrefixes: [] } }

test('excluding the page takes the URL off once', async () => {
    const page = await decorate(url, 'Report - site.test/', {
        domainOnly: true,
    })
    const saved = page.document.title
    page.set('Report')
    page.set(saved)
    await page.store(excluded)
    assert.equal(page.document.title, 'Report - site.test/')
    await page.store(included)
    assert.equal(page.recorded(), 'Report - site.test/')
})

test('an excluded page cannot put the URL back with a saved title', async () => {
    const page = await decorate(url, 'Chat')
    const saved = page.document.title
    await page.store(excluded)
    assert.equal(page.document.title, 'Chat')
    page.set('New message')
    page.set(saved)
    assert.equal(page.document.title, 'Chat')
})
