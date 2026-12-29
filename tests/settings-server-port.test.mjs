// Exercise the real settings submit handler and storage accessors, without a
// browser profile or network. Port text is the value submitted by the form.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function loadSource(path, mocks, globals = {}) {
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
            console,
            ...globals,
        },
    )
    return exports
}

async function savePort(
    storedPort,
    input,
    isDevelopment,
    { storedHostname = 'synthetic-host', hostname = storedHostname } = {},
) {
    const heartbeatData = { url: 'https://example.test/', title: 'Saved page' }
    const sharedBucket = {
        seen: ['2026-01-01T00:00:00.000Z'],
        notified: true,
    }
    // The names are those in the form, so that only the port can change.
    const state = {
        serverPort: storedPort,
        browserName: 'firefox',
        hostname: storedHostname,
        heartbeatData,
        sharedBucket,
    }
    let reloads = 0
    const browser = {
        runtime: { reload: () => reloads++ },
        storage: {
            local: {
                async get(keys) {
                    const stored = [].concat(keys).filter((k) => k in state)
                    return Object.fromEntries(stored.map((k) => [k, state[k]]))
                },
                async set(values) {
                    Object.assign(state, values)
                },
                async remove(key) {
                    delete state[key]
                },
            },
        },
    }
    const listeners = {}
    const button = {
        classList: { add() {}, remove() {} },
        textContent: '',
    }
    const field = (value) => ({
        value,
        addEventListener() {},
        setCustomValidity() {},
    })
    const nodes = {
        '#browser': field('firefox'),
        '#hostname': field('synthetic-host'),
        '#serverPort': field(''),
        'button[type="submit"]': button,
        form: {
            querySelector: () => button,
            addEventListener: (name, listener) => (listeners[name] = listener),
        },
    }
    const document = {
        querySelector: (selector) => nodes[selector],
        addEventListener: (name, listener) => (listeners[name] = listener),
    }
    loadSource(
        'settings/main.ts',
        {
            'webextension-polyfill': browser,
            '../i18n': loadSource('i18n.ts', {}),
            '../storage': loadSource('storage.ts', {
                'webextension-polyfill': browser,
            }),
            '../background/serverUrl': loadSource(
                'background/serverUrl.ts',
                {},
            ),
            '../background/helpers': {
                detectBrowser: () => 'firefox',
                getBrowser: async () => 'firefox',
            },
            '../config': { isDevelopment },
            '../capture-exclusions': loadSource(
                'capture-exclusions.ts',
                {},
                { URL },
            ),
        },
        { document },
    )
    listeners.DOMContentLoaded()
    // The DOM listeners deliberately return void; drain their async work just
    // as the browser does before a user edits and submits the restored form.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(button.disabled, false)
    nodes['#serverPort'].value = input
    nodes['#hostname'].value = hostname
    listeners.submit({ preventDefault() {}, target: nodes.form })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(reloads, 1, 'settings save must reach extension reload')
    assert.equal(state.serverPort, input === '' ? undefined : Number(input))
    return { state, heartbeatData, sharedBucket }
}

for (const isDevelopment of [false, true]) {
    const defaultPort = isDevelopment ? 5666 : 5600
    const mode = isDevelopment ? 'development' : 'production'
    for (const [stored, input] of [
        [undefined, String(defaultPort)],
        [defaultPort, ''],
        [undefined, ''],
        [5700, '5700'],
    ]) {
        test(`${mode}: saving ${stored} as '${input}' preserves the same server's heartbeat`, async () => {
            const { state, heartbeatData, sharedBucket } = await savePort(
                stored,
                input,
                isDevelopment,
            )
            assert.equal(state.heartbeatData, heartbeatData)
            assert.deepEqual(state.sharedBucket, sharedBucket)
        })
    }
    for (const [stored, input] of [
        [undefined, '5700'],
        [5700, ''],
        [5700, '5800'],
    ]) {
        test(`${mode}: saving ${stored} as '${input}' drops the old server's heartbeat`, async () => {
            const { state } = await savePort(stored, input, isDevelopment)
            assert.equal(state.heartbeatData, undefined)
            // The popup's warning was about the old server's bucket. That it
            // was announced once stays, so it isn't announced again.
            assert.equal(state.sharedBucket.seen.length, 0)
            assert.equal(state.sharedBucket.notified, true)
        })
    }
}

// The hostname is asked from the server, so a server on another port has to be
// reachable through these settings before there is one.
test('the port can be saved while the hostname is still unknown', async () => {
    const html = readFileSync(
        new URL('../src/settings/index.html', import.meta.url),
        'utf8',
    )
    const [input] = html.match(/<input[^>]*id="hostname"[^>]*>/)
    assert.doesNotMatch(input, /required/)

    const { state } = await savePort(undefined, '5700', false, {
        storedHostname: '',
    })
    assert.equal('hostname' in state, false, 'an empty name must not be stored')
})

test('clearing the hostname makes the next start ask for it again', async () => {
    const { state } = await savePort(5700, '5700', false, { hostname: '' })
    assert.equal('hostname' in state, false)
})
