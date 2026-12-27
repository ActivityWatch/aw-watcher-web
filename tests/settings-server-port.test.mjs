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
    stripUrlPath = false,
) {
    const heartbeatData = { url: 'https://example.test/', title: 'Saved page' }
    const state = { serverPort: storedPort, heartbeatData }
    let reloads = 0
    // What the background would read if it sampled while the media control
    // message is being handled.
    const atMediaMessage = {}
    const browser = {
        runtime: {
            reload: () => reloads++,
            sendMessage: async () => {
                atMediaMessage.stripUrlPath = state.stripUrlPath
                atMediaMessage.captureExclusions = state.captureExclusions
            },
        },
        storage: {
            local: {
                async get(key) {
                    return { [key]: state[key] }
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
        '#stripUrlPath': { checked: false },
        '#trackBackgroundMedia': { checked: true },
        '#excludedHostnames': field(''),
        '#excludedUrlPrefixes': field(''),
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
    nodes['#stripUrlPath'].checked = stripUrlPath
    nodes['#excludedHostnames'].value = 'private.example'
    listeners.submit({ preventDefault() {}, target: nodes.form })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(reloads, 1, 'settings save must reach extension reload')
    assert.equal(state.serverPort, input === '' ? undefined : Number(input))
    return { state, heartbeatData, atMediaMessage }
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
            const { state, heartbeatData } = await savePort(
                stored,
                input,
                isDevelopment,
            )
            assert.equal(state.heartbeatData, heartbeatData)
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
        })
    }
}

test('Strip URL path is stored before media capture is switched on', async () => {
    const { atMediaMessage } = await savePort(undefined, '', false, true)
    assert.equal(
        atMediaMessage.stripUrlPath,
        true,
        'a sample taken once capture is on must already see the privacy setting',
    )
})

test('capture exclusions are stored before media capture is switched on', async () => {
    const { atMediaMessage } = await savePort(undefined, '', false)
    assert.deepEqual(
        JSON.parse(JSON.stringify(atMediaMessage.captureExclusions)),
        { hostnames: ['private.example'], urlPrefixes: [] },
        'a sample taken once capture is on must already skip an excluded site',
    )
})
