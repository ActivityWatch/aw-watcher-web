// Regression (#289): the settings page saved a browser name the background never chose.
//
// The background persists `browserName` lazily, inside getBucketId() on the
// first heartbeat it actually sends. On Firefox that only happens after the
// user has given consent (heartbeat() bails out while `enabled` is false).
// If the settings page is opened and saved before that first heartbeat,
// restoreOptions() finds no stored name, leaves the <select> on its first
// option ("chrome"), and saveOptions() persists browserName='chrome' together
// with browserNameUserSelected=true. getBrowser() then never auto-detects
// again, so every Firefox event goes to the aw-watcher-web-chrome_<host>
// bucket.
//
// Real code under test: src/storage.ts, src/background/helpers.ts,
// src/background/browserFork.ts, src/settings/main.ts + src/settings/index.html
// (parsed with linkedom). Stubbed: browser.storage.local (in-memory),
// runtime.reload, aw-client.
//
// Run after npm ci: node --test tests/settings-before-first-heartbeat.test.mjs
// Also included in npm test and make test-fast.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { parseHTML } from 'linkedom'

const FIREFOX_UA =
    'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'

function makeBrowser(state) {
    const noopEvent = { addListener() {}, removeListener() {} }
    const pick = (keys) =>
        Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys])
                .filter((k) => state[k] !== undefined)
                .map((k) => [k, state[k]]),
        )
    return {
        reloads: 0,
        runtime: {
            reload() {
                this._owner.reloads++
            },
            // Firefox-only API; plain Firefox reports name "Firefox".
            getBrowserInfo: async () => ({
                name: 'Firefox',
                vendor: 'Mozilla',
            }),
        },
        storage: {
            local: {
                get: async (keys) => pick(keys),
                set: async (data) => void Object.assign(state, data),
                remove: async (key) => void delete state[key],
                onChanged: noopEvent,
            },
        },
    }
}

function load(path, mocks, globals = {}) {
    const source = readFileSync(
        new URL(`../src/${path}`, import.meta.url),
        'utf8',
    )
    const exports = {}
    vm.runInNewContext(
        ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2020,
                esModuleInterop: true,
            },
        }).outputText,
        {
            exports,
            require(name) {
                assert.ok(name in mocks, `Unexpected dependency: ${name}`)
                return mocks[name]
            },
            console: { info() {}, debug() {}, error() {}, warn() {} },
            ...globals,
        },
    )
    return exports
}

// linkedom does not implement HTMLSelectElement.value. Add the HTML-spec
// behaviour: the selected option's value, else the first option's value.
function installSelectValue(window) {
    const proto = window.HTMLSelectElement.prototype
    Object.defineProperty(proto, 'value', {
        configurable: true,
        get() {
            const opts = [...this.querySelectorAll('option')]
            const sel = opts.find((o) => o._selected) ?? opts[0]
            return sel ? sel.getAttribute('value') : ''
        },
        set(v) {
            for (const o of this.querySelectorAll('option'))
                o._selected = o.getAttribute('value') === v
        },
    })
}

function setup(initialState) {
    const state = { ...initialState }
    const browser = makeBrowser(state)
    browser.runtime._owner = browser
    const navigator = { userAgent: FIREFOX_UA }
    const storage = load('storage.ts', { 'webextension-polyfill': browser })
    const helpers = load(
        'background/helpers.ts',
        {
            'webextension-polyfill': browser,
            'aw-client': { FetchError: class extends Error {} },
            '../storage': storage,
            './browserFork': load('background/browserFork.ts', {}),
        },
        { navigator },
    )
    return { state, browser, storage, helpers, navigator }
}

// linkedom does not check fields. This is the browser's rule for the two
// constraints used here: disabled fields are skipped, hidden ones are not.
function fieldsRefusingSubmit(form) {
    return [...form.querySelectorAll('input')]
        .filter((input) => {
            if (input.disabled) return false
            const value = input.value ?? ''
            if (value === '') return input.required
            const pattern = input.getAttribute('pattern')
            return pattern && !new RegExp(`^(?:${pattern})$`, 'v').test(value)
        })
        .map((input) => input.id)
}

async function openAndSaveSettings(
    { browser, storage, helpers, navigator },
    edit,
) {
    const html = readFileSync(
        new URL('../src/settings/index.html', import.meta.url),
        'utf8',
    )
    const { window, document } = parseHTML(html)
    installSelectValue(window)
    // linkedom has no form validation either.
    window.HTMLInputElement.prototype.setCustomValidity = () => {}
    window.HTMLInputElement.prototype.reportValidity = () => true
    window.close = () => {}
    load(
        'settings/main.ts',
        {
            'webextension-polyfill': browser,
            '../storage': storage,
            '../background/helpers': helpers,
            '../background/serverUrl': load('background/serverUrl.ts', {}),
            '../config': { default: { isDevelopment: false } },
            '../capture-exclusions': load('capture-exclusions.ts', {}, { URL }),
        },
        { document, window, navigator },
    )
    document.dispatchEvent(new window.Event('DOMContentLoaded'))
    // let initializeOptions()/restoreOptions() finish
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    const selectShown = document.querySelector('#browser').value
    edit(document)
    const form = document.querySelector('form')
    const refusedBy = fieldsRefusingSubmit(form)
    if (refusedBy.length > 0) return { selectShown, refusedBy }
    const ev = new window.Event('submit')
    form.dispatchEvent(ev)
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    return { selectShown, refusedBy }
}

test('control: Firefox without visiting settings -> background picks "firefox"', async () => {
    const env = setup({ hostname: 'laptop' })
    assert.equal(await env.helpers.getBrowser(), 'firefox')
})

test('Firefox: settings saved before the first heartbeat must not pin browserName to "chrome"', async () => {
    // Fresh Firefox install, consent tab open, consent not given yet:
    // enabled is unset, no heartbeat has run, so browserName is not stored.
    const env = setup({ hostname: 'laptop', consentRequired: true })
    // User opens Settings from the popup to set an API key, saves.
    const { selectShown } = await openAndSaveSettings(env, (doc) => {
        doc.querySelector('#apiKey').value = 'secret'
    })
    assert.equal(env.browser.reloads, 1, 'save completed and reloaded')
    console.log('select shown on open:', selectShown)
    console.log('stored after save:', {
        browserName: env.state.browserName,
        browserNameUserSelected: env.state.browserNameUserSelected,
    })
    // User then accepts consent; the first heartbeat computes the bucket.
    const bucketBrowser = await env.helpers.getBrowser()
    console.log('getBrowser() after consent:', bucketBrowser)
    assert.equal(
        bucketBrowser,
        'firefox',
        `Firefox events would go to aw-watcher-web-${bucketBrowser}_laptop`,
    )
})

function pickBrowser(doc, name) {
    const select = doc.querySelector('#browser')
    select.value = name
    select.dispatchEvent(new doc.defaultView.Event('change'))
}

test('a custom browser name left behind in the hidden field does not block Save (#348)', async () => {
    const env = setup({ hostname: 'laptop', browserName: 'firefox' })
    const { refusedBy } = await openAndSaveSettings(env, (doc) => {
        pickBrowser(doc, 'other')
        doc.querySelector('#customBrowser').value = 'my browser'
        pickBrowser(doc, 'chrome')
    })
    assert.deepEqual(refusedBy, [])
    assert.equal(env.state.browserName, 'chrome')
})

test('a custom browser name may be typed with capitals and is stored in lower case (#348)', async () => {
    const env = setup({ hostname: 'laptop', browserName: 'firefox' })
    const { refusedBy } = await openAndSaveSettings(env, (doc) => {
        pickBrowser(doc, 'other')
        doc.querySelector('#customBrowser').value = 'Helium'
    })
    assert.deepEqual(refusedBy, [])
    assert.equal(env.state.browserName, 'helium')
})

test('"Other..." still needs a valid name, also when a stored one is shown', async () => {
    for (const name of ['', 'my browser']) {
        const env = setup({ hostname: 'laptop', browserName: 'helium' })
        const { selectShown, refusedBy } = await openAndSaveSettings(
            env,
            (doc) => (doc.querySelector('#customBrowser').value = name),
        )
        assert.equal(selectShown, 'other')
        assert.deepEqual(refusedBy, ['customBrowser'])
    }
})

for (const hostname of ['ПК-Иван', "Erik's PC", 'büro (2)', 'desktop.lan']) {
    test(`settings can be saved with the detected hostname ${hostname} (#347)`, async () => {
        const env = setup({ hostname, browserName: 'firefox' })
        const { refusedBy } = await openAndSaveSettings(env, (doc) => {
            doc.querySelector('#profileName').value = 'Work'
        })
        assert.deepEqual(refusedBy, [])
        assert.equal(env.state.profileName, 'Work')
        assert.equal(env.state.hostname, hostname)
    })
}

// The bucket id, which ends in the hostname, goes into request paths as it is.
test('a hostname that would break the request path is refused', async () => {
    for (const hostname of ['a/b', 'a\\b', 'a?b', 'a#b', 'a%b']) {
        const env = setup({ hostname: 'laptop', browserName: 'firefox' })
        const { refusedBy } = await openAndSaveSettings(
            env,
            (doc) => (doc.querySelector('#hostname').value = hostname),
        )
        assert.deepEqual(refusedBy, ['hostname'], hostname)
    }
})

test('a hostname of only spaces counts as blank', async () => {
    const env = setup({ hostname: 'laptop', browserName: 'firefox' })
    await openAndSaveSettings(
        env,
        (doc) => (doc.querySelector('#hostname').value = '  '),
    )
    assert.equal('hostname' in env.state, false)
})
