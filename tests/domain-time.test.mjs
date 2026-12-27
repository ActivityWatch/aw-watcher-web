import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const source = readFileSync(
    new URL('../src/popup/domain-time.ts', import.meta.url),
    'utf8',
)
const resolvedSource = source.replace(
    "'punycode.js'",
    JSON.stringify(
        pathToFileURL(
            createRequire(import.meta.url).resolve(
                'punycode.js/punycode.es6.js',
            ),
        ).href,
    ),
)
const { outputText } = ts.transpileModule(resolvedSource, {
    compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ESNext,
    },
})
const { buildDomainTimeQuery: build, formatDuration } = await import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
)
const CHROME = { browser: 'chrome', hostname: 'bob-pc' }
const buildDomainTimeQuery = (bucketId, url, now) =>
    build(bucketId, url, CHROME, now)
const urlFilter = (query) =>
    new RegExp(
        query
            .find((line) => line.includes('"url"'))
            .match(/"url", "(.*)"\);$/)[1],
    )

test('query uses local midnight through now and quotes bucket identifiers', () => {
    const now = new Date(2026, 9, 18, 14, 30)
    const result = buildDomainTimeQuery(
        'aw-watcher-web-chrome_bob',
        'https://Example.COM/path',
        now,
    )
    assert.equal(result.hostname, 'example.com')
    assert.equal(
        result.timeperiods[0],
        `${new Date(2026, 9, 18).toISOString()}/${now.toISOString()}`,
    )
    assert.equal(
        result.query[0],
        'events = flood(query_bucket("aw-watcher-web-chrome_bob"));',
    )
    assert.equal(result.query.at(-1), 'RETURN = sum_durations(events);')
    assert.equal(
        buildDomainTimeQuery('bucket"; RETURN = 123;', 'https://example.com'),
        undefined,
    )
})

test('hostname regex includes ports but not subdomains or lookalikes', () => {
    const { query } = buildDomainTimeQuery('bucket', 'https://example.com/')
    const regex = urlFilter(query)
    for (const url of [
        'https://example.com',
        'http://example.com/a',
        'https://example.com:8443/a',
        'https://EXAMPLE.com/?q=x',
        'https://user:pass@example.com/a',
    ]) {
        assert.ok(regex.test(url), url)
    }
    for (const url of [
        'https://sub.example.com/',
        'https://example.com.evil/',
        'https://exampleXcom/',
        'https://example.com@evil.com/',
        'https://evil.com?@example.com/',
        'https://evil.com#@example.com/',
        'file://example.com/',
    ]) {
        assert.equal(regex.test(url), false, url)
    }
})

test('IPv6 hosts are escaped, and non-web or missing URLs are unsupported', () => {
    const result = buildDomainTimeQuery('bucket', 'http://[::1]:5600/')
    const regex = urlFilter(result.query)
    assert.ok(regex.test('http://[::1]:5600/path'))
    for (const url of [
        undefined,
        '',
        'not a URL',
        'about:blank',
        'chrome://extensions',
        'file:///tmp/page',
        'ftp://example.com',
    ]) {
        assert.equal(buildDomainTimeQuery('bucket', url), undefined)
    }
})

test('durations show zero, sub-minute, minutes and hours without rounding up', () => {
    assert.equal(formatDuration(0), '0m')
    assert.equal(formatDuration(12.5), '<1m')
    assert.equal(formatDuration(60), '1m')
    assert.equal(formatDuration(4319), '1h 11m')
    assert.equal(formatDuration(7200), '2h 0m')
})

test('IDN hostname matches Unicode stored heartbeats and ASCII URL forms', () => {
    const { query } = buildDomainTimeQuery(
        'bucket',
        'https://xn--bcher-kva.example/',
    )
    const regex = urlFilter(query)
    assert.ok(regex.test('https://bücher.example/path'))
    assert.ok(regex.test('https://xn--bcher-kva.example/path'))
    assert.equal(regex.test('https://sub.bücher.example/'), false)
})

test('only time with the browser in front and the user present counts', () => {
    const { query } = build(
        'aw-watcher-web-chrome_bob-pc',
        'https://example.com/',
        CHROME,
    )
    assert.deepEqual(query.slice(2), [
        'window = flood(query_bucket(find_bucket("aw-watcher-window_", "bob-pc")));',
        String.raw`window = filter_keyvals_regex(window, "app", "(?i)(?:^com\.google\.Chrome$|^com\.google\.ChromeDev$|^org\.chromium\.Chromium$|^company\.thebrowser\.dia$|^(google[-_ ]?chrome|chrome|chromium|ungoogled[-_ ]?chromium|arc(\.exe)?$|dia(\.exe)?$|helium(\.exe)?$|roar(\.exe)?$))");`,
        'afk = flood(query_bucket(find_bucket("aw-watcher-afk_", "bob-pc")));',
        'not_afk = filter_keyvals(afk, "status", ["not-afk"]);',
        'window = filter_period_intersect(window, not_afk);',
        'events = filter_period_intersect(events, window);',
        'RETURN = sum_durations(events);',
    ])
})

test('the app pattern matches the names the window watcher reports', () => {
    const { query } = build('bucket', 'https://example.com/', {
        browser: 'edge',
        hostname: 'pc',
    })
    // query2 uses Python/Rust regexes; JavaScript takes the flag separately.
    const source = query[3].match(/"app", "\(\?i\)(.*)"\);$/)[1]
    const app = new RegExp(source, 'i')
    for (const name of ['msedge.exe', 'Microsoft-edge', 'com.microsoft.Edge'])
        assert.ok(app.test(name), name)
    for (const name of ['Google-chrome', 'com.microsoft.Edgeless'])
        assert.equal(app.test(name), false, name)
})

test('Chromium forks that run the Chrome build count as chrome', () => {
    const { query } = build('bucket', 'https://example.com/', CHROME)
    const source = query[3].match(/"app", "\(\?i\)(.*)"\);$/)[1]
    const app = new RegExp(source, 'i')
    for (const name of [
        'Arc',
        'arc.exe',
        'Dia',
        'dia.exe',
        'company.thebrowser.dia',
        'Helium',
        'Roar',
        'Ungoogled-Chromium',
        'ungoogled chromium',
    ])
        assert.ok(app.test(name), name)
    for (const name of ['archive', 'Dialog', 'Diagrams'])
        assert.equal(app.test(name), false, name)
})

test('no total without a known browser or computer name', () => {
    const url = 'https://example.com/'
    assert.equal(
        build('bucket', url, { browser: 'firefox', hostname: 'pc' }),
        undefined,
    )
    assert.equal(
        build('bucket', url, { browser: 'chrome', hostname: undefined }),
        undefined,
    )
    assert.equal(
        build('bucket', url, { browser: 'chrome', hostname: 'a";b' }),
        undefined,
    )
})

test('bucket ids of a named profile are accepted', () => {
    for (const bucket of [
        'aw-watcher-web-chrome_bob-pc~Work',
        'aw-watcher-web-chrome_bob-pc~Arbete hemma',
        'aw-watcher-web-chrome_bob-pc~Jörg~2f~',
    ])
        assert.ok(buildDomainTimeQuery(bucket, 'https://example.com/'), bucket)
})
