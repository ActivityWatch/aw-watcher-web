// Execute actual TypeScript modules with isolated browser/storage/network doubles.
// Run: node --test tests/capture-exclusions.test.cjs
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')

function harness(rules = { hostnames: [], urlPrefixes: [] }) {
    let tab = {
        id: 1,
        url: 'https://allowed.example/page',
        title: 'Allowed',
        incognito: false,
    }
    let previous
    let now = 1700000000000
    let failingOperation
    let stripUrlPath = false
    let referrer
    class Clock extends Date {
        constructor(...args) {
            super(...(args.length ? args : [now]))
        }
    }
    function maybeFail(operation) {
        if (failingOperation === operation) {
            failingOperation = undefined
            throw new Error(`${operation} failed`)
        }
    }
    const sent = []
    const logs = []
    const cache = {}
    const storage = {
        getEnabled: async () => true,
        getHeartbeatData: async () => previous,
        setHeartbeatData: async (data) => {
            previous = data
        },
        getProfileName: async () => '',
        getCaptureExclusions: async () => rules,
        getStripUrlPath: async () => stripUrlPath,
        getReferrerEnabled: async () => referrer !== undefined,
    }
    const mocks = {
        'webextension-polyfill': {},
        './helpers': {
            getActiveWindowTab: async () => tab,
            getTab: async () => tab,
            getTabCount: async () => 1,
            getTabGroup: async () => undefined,
            getTabReferrer: async () => referrer,
        },
        '../config': {
            heartbeat: { intervalInSeconds: 60, alarmName: 'heartbeat' },
        },
        'aw-client': {},
        './client': {
            getBucketId: async () => {
                maybeFail('getBucketId')
                return 'synthetic'
            },
            sendHeartbeat: async (_c, _b, timestamp, data, pulsetime) => {
                maybeFail('sendHeartbeat')
                sent.push({ timestamp: timestamp.getTime(), data, pulsetime })
            },
        },
        '../storage': storage,
        './urlInTitle': { originalTitle: async (_id, _url, title) => title },
        // Order-insensitive like the real `deep-equal` the production code
        // imports, so a field added in a different key order does not read as
        // a data change here.
        'deep-equal': (a, b) => {
            const canonical = (value) =>
                Array.isArray(value)
                    ? value.map(canonical)
                    : value && typeof value === 'object'
                      ? Object.fromEntries(
                            Object.keys(value)
                                .sort()
                                .map((k) => [k, canonical(value[k])]),
                        )
                      : value
            return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
        },
        'punycode.js': require('punycode.js'),
    }
    function load(filename) {
        if (cache[filename]) return cache[filename]
        const exports = {}
        cache[filename] = exports
        const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2020,
                esModuleInterop: true,
            },
        }).outputText
        vm.runInNewContext(output, {
            exports,
            URL,
            Date: Clock,
            console: Object.fromEntries(
                ['debug', 'warn', 'error'].map((level) => [
                    level,
                    (...args) => logs.push(args.join(' ')),
                ]),
            ),
            require: (name) =>
                name in mocks
                    ? mocks[name]
                    : load(path.resolve(path.dirname(filename), name + '.ts')),
        })
        return exports
    }
    // The real sanitizeUrl; the other helpers stay doubles.
    mocks['./browserFork'] = {}
    mocks['./helpers'].sanitizeUrl = load(
        path.join(root, 'src/background/helpers.ts'),
    ).sanitizeUrl
    const heartbeat = load(path.join(root, 'src/background/heartbeat.ts'))
    return {
        sent,
        logs,
        rules,
        advance(ms) {
            now += ms
        },
        setReferrer(url) {
            referrer = url
        },
        stripPaths() {
            stripUrlPath = true
        },
        failNext(operation) {
            failingOperation = operation
        },
        get previous() {
            return previous
        },
        setTab(url, title = 'Private title') {
            tab = { ...tab, url, title }
        },
        tick: () => heartbeat.sendInitialHeartbeat({}),
        activate: () => heartbeat.tabActivatedListener({})({ tabId: 1 }),
        alarm: () =>
            heartbeat.heartbeatAlarmListener({})({ name: 'heartbeat' }),
        update: () =>
            heartbeat.tabUpdatedListener({})(1, { url: tab.url }, tab),
    }
}

test('empty defaults preserve previous/current sends', async () => {
    const h = harness()
    await h.tick()
    h.setTab('https://other.example/', 'Other')
    await h.tick()
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[1].data.url, 'https://allowed.example/page')
    assert.equal(h.sent[2].data.url, 'https://other.example/')
})

for (const listener of ['tick', 'activate', 'alarm', 'update']) {
    test(`${listener} never sends or logs excluded URL/title`, async () => {
        const h = harness({ hostnames: [], urlPrefixes: ['chrome://newtab/'] })
        h.setTab('chrome://newtab/', 'Sensitive new tab title')
        await h[listener]()
        assert.equal(h.sent.length, 0)
        assert.ok(!h.logs.join('\n').includes('chrome://newtab/'))
        assert.ok(!h.logs.join('\n').includes('Sensitive new tab title'))
        assert.equal(h.previous, null)
    })
}

test('exact hostnames ignore case but not subdomains or suffix lookalikes', async () => {
    const h = harness({ hostnames: ['PRIVATE.EXAMPLE'], urlPrefixes: [] })
    for (const url of [
        'https://private.example/a',
        'http://private.example:8080/b',
    ]) {
        h.setTab(url)
        await h.tick()
    }
    assert.equal(h.sent.length, 0)
    h.setTab('https://sub.private.example/')
    await h.tick()
    h.setTab('https://private.example.evil/')
    await h.tick()
    assert.equal(h.sent.length, 3)
})

test('tracked → excluded → same tracked URL starts a new pulse without replay', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    await h.tick()
    h.setTab('https://private.example/secret', 'Secret')
    await h.tick()
    assert.equal(h.previous, null)
    h.setTab('https://allowed.example/page', 'Allowed')
    await h.tick()
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[2].pulsetime, 0)
    await h.tick()
    assert.equal(h.sent[3].pulsetime, 100)
})

test('switching into an excluded page closes the permitted event first', async () => {
    // Without a closing heartbeat the permitted event's duration stops at the
    // previous heartbeat, losing up to one interval on every switch into an
    // excluded page.
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    await h.tick()
    h.advance(55000)
    h.setTab('https://private.example/secret', 'Secret')
    await h.tick()
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].data.url, 'https://allowed.example/page')
    assert.equal(h.sent[1].pulsetime, 100)
    assert.equal(h.sent[1].timestamp, h.sent[0].timestamp + 55000 - 1)
    assert.equal(h.previous, null)
    // The closing send must not leak the excluded tab.
    assert.ok(!h.logs.join('\n').includes('private.example'))
})

for (const operation of ['getBucketId', 'sendHeartbeat']) {
    test(`a failed closing ${operation} still persists the exclusion gap`, async () => {
        const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
        await h.tick()
        h.advance(55000)
        h.failNext(operation)
        h.setTab('https://private.example/secret', 'Secret')
        await assert.rejects(h.tick(), new RegExp(`${operation} failed`))
        assert.equal(h.previous, null)
        // A later alarm must not retry the old page across excluded time.
        h.advance(60000)
        await h.alarm()
        assert.equal(h.sent.length, 1)
        h.setTab('https://allowed.example/page', 'Allowed')
        await h.tick()
        assert.equal(h.sent.length, 2)
        assert.equal(h.sent[1].pulsetime, 0)
        assert.ok(!h.logs.join('\n').includes('private.example'))
        assert.ok(!h.logs.join('\n').includes('Secret'))
    })
}

test('new rules exclude remembered data before previous-payload logging/replay', async () => {
    const h = harness()
    await h.tick()
    h.logs.length = 0
    h.rules.hostnames.push('allowed.example')
    h.setTab('https://other.example/', 'Other')
    await h.tick()
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].data.url, 'https://other.example/')
    assert.ok(!h.logs.join('\n').includes('allowed.example'))
    assert.equal(h.sent[1].pulsetime, 0)
})

test('URL-prefix rules see the full URL when paths are stripped', async () => {
    const h = harness({
        hostnames: [],
        urlPrefixes: ['https://site.example/private/'],
    })
    h.stripPaths()
    h.setTab('https://site.example/private/page', 'Secret')
    await h.tick()
    assert.equal(h.sent.length, 0)
    h.setTab('https://site.example/public', 'Public')
    await h.tick()
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].data.url, 'https://site.example/')
})

test('closing before an exclusion strips a path remembered before stripping was on', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    await h.tick()
    h.stripPaths()
    h.logs.length = 0
    h.setTab('https://private.example/secret', 'Secret')
    await h.tick()
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].data.url, 'https://allowed.example/')
    assert.ok(!h.logs.join('\n').includes('/page'))
})

test('a new URL-prefix rule matches a remembered URL before it is stripped', async () => {
    const h = harness()
    await h.tick()
    h.stripPaths()
    h.rules.urlPrefixes.push('https://allowed.example/page')
    h.setTab('https://other.example/', 'Other')
    await h.tick()
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].data.url, 'https://other.example/')
    assert.equal(h.sent[1].pulsetime, 0)
})

// The two replay paths must treat a remembered event's referrer alike. Both
// tests store a permitted page with a referrer, then change the rules or the
// strip setting while it is open, then move on.
test('a rule added for the referrer host while a page is open stops both replays', async () => {
    for (const next of [
        'https://other.example/',
        'https://private.example/x',
    ]) {
        const h = harness({ hostnames: [], urlPrefixes: [] })
        h.setReferrer('https://from.example/secret/path')
        await h.tick()
        assert.equal(h.previous.referrer, 'https://from.example/secret/path')
        h.rules.hostnames.push('from.example')
        h.rules.hostnames.push('private.example')
        h.advance(55000)
        h.logs.length = 0
        h.setTab(next, 'Next')
        await h.tick()
        const replay = h.sent[1]
        assert.equal(replay.data.url, 'https://allowed.example/page')
        assert.ok(!('referrer' in replay.data), `referrer replayed for ${next}`)
        assert.ok(!h.logs.join('\n').includes('from.example'))
    }
})

test('a URL-prefix rule on the referrer is checked before stripping, in both replays', async () => {
    for (const next of [
        'https://other.example/',
        'https://private.example/x',
    ]) {
        const h = harness({
            hostnames: ['private.example'],
            urlPrefixes: [],
        })
        h.setReferrer('https://from.example/secret/path')
        await h.tick()
        h.stripPaths()
        h.rules.urlPrefixes.push('https://from.example/secret/')
        h.advance(55000)
        h.setTab(next, 'Next')
        await h.tick()
        const replay = h.sent[1]
        assert.equal(replay.data.url, 'https://allowed.example/')
        assert.ok(!('referrer' in replay.data), `referrer replayed for ${next}`)
    }
})

test('switching on Strip URL path shortens the remembered referrer in both replays', async () => {
    for (const next of [
        'https://other.example/',
        'https://private.example/x',
    ]) {
        const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
        h.setReferrer('https://from.example/some/path?q=1')
        await h.tick()
        h.stripPaths()
        h.advance(55000)
        h.setTab(next, 'Next')
        await h.tick()
        const replay = h.sent[1]
        assert.equal(replay.data.url, 'https://allowed.example/')
        assert.equal(replay.data.referrer, 'https://from.example/')
    }
})

test('queued exclusion transition retains ordering', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    await h.tick()
    h.setTab('https://private.example/secret')
    const excluded = h.update()
    h.setTab('https://allowed.example/page', 'Allowed')
    const returned = h.update()
    await Promise.all([excluded, returned])
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[2].pulsetime, 0)
    assert.ok(!h.logs.join('\n').includes('private.example'))
})

test('Unicode hostname rules match browser punycode hosts', async () => {
    const h = harness({ hostnames: ['bücher.example'], urlPrefixes: [] })
    h.setTab('https://xn--bcher-kva.example/secret')
    await h.tick()
    assert.equal(h.sent.length, 0)
})

test('Unicode URL prefix rules match browser punycode tab URLs', async () => {
    const h = harness({
        hostnames: [],
        urlPrefixes: ['https://bücher.example/secret'],
    })
    h.setTab('https://xn--bcher-kva.example/secret/page')
    await h.tick()
    assert.equal(h.sent.length, 0)
})

test('new punycode prefix excludes decoded remembered payload', async () => {
    const h = harness()
    h.setTab('https://xn--bcher-kva.example/secret')
    await h.tick()
    h.logs.length = 0
    h.rules.urlPrefixes.push('https://xn--bcher-kva.example/secret')
    h.setTab('https://allowed.example/', 'Allowed')
    await h.tick()
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].pulsetime, 0)
    assert.ok(!h.logs.join('\n').includes('bücher'))
})

test('excluded URL with empty title still clears the remembered event', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    await h.tick()
    h.setTab('https://private.example/', '')
    await h.tick()
    assert.equal(h.previous, null)
    h.setTab('https://allowed.example/page', 'Allowed')
    await h.tick()
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[2].pulsetime, 0)
})

function loadExclusions() {
    const filename = path.join(root, 'src/capture-exclusions.ts')
    const exports = {}
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
    }).outputText
    vm.runInNewContext(output, { exports, URL })
    return exports
}

test('hostname rules accept ports, pasted URLs, and *. subdomain wildcards', () => {
    const { parseHostnameRule } = loadExclusions()
    // Spread into this realm's objects: deepEqual is prototype-sensitive
    // across vm contexts.
    const rule = (input) => ({ ...parseHostnameRule(input) })
    assert.deepEqual(rule('private.example'), {
        hostname: 'private.example',
        includeSubdomains: false,
    })
    assert.deepEqual(rule('PRIVATE.EXAMPLE:443'), {
        hostname: 'private.example',
        includeSubdomains: false,
    })
    assert.deepEqual(rule('https://private.example/'), {
        hostname: 'private.example',
        includeSubdomains: false,
    })
    assert.deepEqual(rule('*.private.example'), {
        hostname: 'private.example',
        includeSubdomains: true,
    })
    // WHATWG keeps IPv6 hosts bracketed and accepts `_` in labels; both are
    // hosts the browser reports in tab URLs, so a rule for them must save.
    assert.deepEqual(rule('[::1]:8080'), {
        hostname: '[::1]',
        includeSubdomains: false,
    })
    assert.deepEqual(rule('http://[::1]/'), {
        hostname: '[::1]',
        includeSubdomains: false,
    })
    assert.deepEqual(rule('my_host.lan'), {
        hostname: 'my_host.lan',
        includeSubdomains: false,
    })
    for (const invalid of [
        '',
        'not a host',
        'private.example/path',
        'https://private.example/secret/',
        'chrome://newtab/',
        'https://https://private.example',
    ]) {
        assert.equal(parseHostnameRule(invalid), null, invalid)
    }
})

test('hostname rules refuse leading dots and empty labels', () => {
    const { parseHostnameRule } = loadExclusions()
    for (const invalid of [
        '.private.example',
        '..private.example',
        'private..example',
        '*. .private.example',
        '.',
    ]) {
        assert.equal(parseHostnameRule(invalid), null, invalid)
    }
    // A trailing dot still denotes the same fully-qualified host.
    assert.deepEqual(
        { ...parseHostnameRule('private.example.') },
        {
            hostname: 'private.example',
            includeSubdomains: false,
        },
    )
})

test('single-label intranet hostname rules save and exclude only matching hosts', async () => {
    const { parseHostnameRule } = loadExclusions()
    for (const [rule, hostname] of [
        ['nas', 'nas'],
        ['http://intranet:8080/', 'intranet'],
        ['my_host', 'my_host'],
        ['*.router', 'router'],
    ]) {
        assert.deepEqual(
            { ...parseHostnameRule(rule) },
            {
                hostname,
                includeSubdomains: rule.startsWith('*.'),
            },
        )
        const h = harness({ hostnames: [rule], urlPrefixes: [] })
        h.setTab(`http://${hostname}:8080/secret`)
        await h.tick()
        assert.equal(h.sent.length, 0, rule)
        assert.equal(h.previous, null)
        h.setTab(`http://sub.${hostname}/secret`)
        await h.tick()
        assert.equal(h.sent.length, rule.startsWith('*.') ? 0 : 1, rule)
        h.setTab(`http://${hostname}.example/`)
        await h.tick()
        assert.equal(h.sent.at(-1).data.url, `http://${hostname}.example/`)
    }
})

test('IPv6 and underscore hostname rules exclude the site', async () => {
    const h = harness({
        hostnames: ['[::1]:8080', 'my_host.lan'],
        urlPrefixes: [],
    })
    h.setTab('http://[::1]:8080/admin')
    await h.tick()
    h.setTab('http://my_host.lan/secret')
    await h.tick()
    assert.equal(h.sent.length, 0)
})

test('port and pasted-URL hostname rules exclude the site', async () => {
    const h = harness({
        hostnames: ['private.example:443', 'https://other.private.example/'],
        urlPrefixes: [],
    })
    h.setTab('https://private.example/secret')
    await h.tick()
    h.setTab('https://other.private.example/x')
    await h.tick()
    assert.equal(h.sent.length, 0)
})

test('fully-qualified (trailing-dot) hosts still match the exclusion', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    h.setTab('https://private.example./secret')
    await h.tick()
    assert.equal(h.sent.length, 0)
    assert.equal(h.previous, null)
})

test('url-prefix rules must be absolute http(s) URLs', () => {
    const { parseUrlPrefix } = loadExclusions()
    assert.equal(
        parseUrlPrefix('https://example.com/private/'),
        'https://example.com/private/',
    )
    assert.equal(parseUrlPrefix('http://example.com/'), 'http://example.com/')
    for (const invalid of [
        '',
        'example.com/private/',
        'www.example.com/secret',
        'localhost:3000/private/',
        'example.com:8080/private/',
        'chrome:newtab',
        'htps://example.com/',
        'ftp://example.com/',
        'not a url',
    ]) {
        assert.equal(parseUrlPrefix(invalid), null, invalid)
    }
})

test('URL prefixes accept browser and file URLs that have no web host', () => {
    const { parseUrlPrefix, isCaptureExcluded } = loadExclusions()
    // `chrome://newtab/` is the example given in the README and settings page.
    for (const [prefix, url] of [
        ['chrome://newtab/', 'chrome://newtab/'],
        ['edge://settings/', 'edge://settings/passwords'],
        ['about:', 'about:config'],
        ['file:///home/me/private/', 'file:///home/me/private/notes.txt'],
        ['file:///home/me/my notes/', 'file:///home/me/my%20notes/a.txt'],
        ['chrome-extension://abc/', 'chrome-extension://abc/page.html'],
        ['moz-extension://abc/', 'moz-extension://abc/page.html'],
        ['safari-web-extension://abc/', 'safari-web-extension://abc/page.html'],
    ]) {
        assert.equal(parseUrlPrefix(prefix), prefix, prefix)
        assert.equal(
            isCaptureExcluded(url, { hostnames: [], urlPrefixes: [prefix] }),
            true,
            prefix,
        )
    }
})

test('URL prefixes normalize scheme and host but preserve path case', () => {
    const { isCaptureExcluded } = loadExclusions()
    const rules = {
        hostnames: [],
        urlPrefixes: ['HTTPS://Private.Example/My notes/'],
    }
    assert.equal(
        isCaptureExcluded('https://private.example/My%20notes/a', rules),
        true,
    )
    assert.equal(
        isCaptureExcluded('https://private.example/my%20notes/a', rules),
        false,
    )
    assert.equal(
        isCaptureExcluded('https://other.example/My%20notes/a', rules),
        false,
    )
})

test('a URL prefix without a path covers that host and port only', () => {
    const { isCaptureExcluded } = loadExclusions()
    const excluded = (rule, url) =>
        isCaptureExcluded(url, { hostnames: [], urlPrefixes: [rule] })
    for (const [rule, url] of [
        ['https://private.example', 'https://private.example/'],
        ['https://private.example', 'https://private.example/a?b#c'],
        ['HTTPS://Private.Example', 'https://private.example/a'],
        ['https://private.example:443', 'https://private.example/a'],
        ['https://bücher.example', 'https://xn--bcher-kva.example/a'],
        ['http://localhost:3000', 'http://localhost:3000/a'],
        ['http://[::1]:3000', 'http://[::1]:3000/a'],
        ['chrome://newtab', 'chrome://newtab/'],
        ['https://private.example', 'view-source:https://private.example/'],
        // Longer prefixes and `file://` still match as text.
        ['https://private.example/pri', 'https://private.example/private'],
        ['https://private.example?q', 'https://private.example/?q=1'],
        ['file://', 'file:///home/me/a.html'],
    ])
        assert.equal(excluded(rule, url), true, `${rule} should cover ${url}`)
    for (const [rule, url] of [
        ['https://private.example', 'https://private.example.org/'],
        ['https://private.example', 'https://private.example:8443/'],
        ['http://localhost:3000', 'http://localhost:30001/'],
        ['https://bücher.example', 'https://xn--bcher-kva.example.org/'],
        ['chrome://newtab', 'chrome://newtab-footer/'],
    ])
        assert.equal(excluded(rule, url), false, `${rule} is not ${url}`)
})

test('*. hostname rules exclude subdomains but not suffix lookalikes', async () => {
    const h = harness({ hostnames: ['*.private.example'], urlPrefixes: [] })
    for (const url of [
        'https://private.example/a',
        'https://a.b.private.example/c',
    ]) {
        h.setTab(url)
        await h.tick()
    }
    assert.equal(h.sent.length, 0)
    h.setTab('https://private.example.evil/')
    await h.tick()
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].data.url, 'https://private.example.evil/')
})

test('hostname rules exclude reader-view, view-source and blob tabs', async () => {
    const h = harness({ hostnames: ['private.example'], urlPrefixes: [] })
    for (const url of [
        'about:reader?url=https%3A%2F%2Fprivate.example%2Farticle',
        'view-source:https://private.example/page',
        'blob:https://private.example/6b1f0f5e-1f7a-4b6e-9f2b-2f0d1b1c9e77',
    ]) {
        h.setTab(url)
        await h.tick()
    }
    assert.equal(h.sent.length, 0)
})

test('a url prefix also covers the wrapped url in a reader-view tab', async () => {
    const h = harness({
        hostnames: [],
        urlPrefixes: ['https://private.example/'],
    })
    h.setTab('about:reader?url=https%3A%2F%2Fprivate.example%2Farticle')
    await h.tick()
    assert.equal(h.sent.length, 0)
    // An unrelated host in reader view is still recorded.
    h.setTab('about:reader?url=https%3A%2F%2Fallowed.example%2Farticle')
    await h.tick()
    assert.equal(h.sent.length, 1)
})
