// The "Tab groups" setting is the optional permission itself, granted or
// removed by a button at once (Save has nothing to do with it). Runs the real
// settings page script against an in-memory permission store.
//
// Run with: node --test tests/settings-tab-groups.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const SOURCE = ts.transpileModule(
    readFileSync(new URL('../src/settings/main.ts', import.meta.url), 'utf8'),
    {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
    },
).outputText

const settled = () => new Promise((resolve) => setImmediate(resolve))

async function openSettings({
    granted = false,
    answer = true,
    removable = true,
    target,
} = {}) {
    const state = { granted, requests: 0, removals: 0, reloads: 0 }
    const isTabGroups = (p) => p?.permissions?.[0] === 'tabGroups'
    const browser = {
        runtime: {
            reload: () => state.reloads++,
            getPlatformInfo: async () => ({ os: 'linux' }),
        },
        storage: { local: { get: async () => ({}), remove: async () => {} } },
        permissions: {
            contains: async (p) => isTabGroups(p) && state.granted,
            async request(p) {
                assert.ok(isTabGroups(p))
                state.requests++
                state.granted ||= answer
                return answer
            },
            async remove(p) {
                if (!isTabGroups(p)) return true
                state.removals++
                if (!removable) throw new Error('synthetic failure')
                state.granted = false
                return true
            },
        },
    }
    const nodes = {}
    const node = (selector) => {
        const listeners = {}
        return (nodes[selector] = {
            value: '',
            checked: false,
            hidden: false,
            style: {},
            dataset: {},
            options: [],
            classList: { add() {}, remove() {} },
            setCustomValidity() {},
            querySelector: () => nodes['button[type="submit"]'],
            addEventListener: (name, fn) => (listeners[name] = fn),
            emit: (name, event) => listeners[name](event),
        })
    }
    for (const selector of [
        '#browser',
        '#hostname',
        '#tabGroupsToggle',
        '#tabGroupsOption',
        'button[type="submit"]',
        'form',
    ])
        node(selector)
    const document = node('document')
    document.querySelector = (selector) => nodes[selector]
    document.querySelectorAll = () => []
    // Every storage accessor: getters find nothing, setters do nothing.
    const storage = new Proxy({}, { get: () => async () => undefined })
    vm.runInNewContext(SOURCE, {
        exports: {},
        console,
        document,
        window: { close() {} },
        require: (name) =>
            ({
                'webextension-polyfill': browser,
                '../storage': {
                    ...Object.fromEntries(
                        [...SOURCE.matchAll(/storage_1\.(\w+)/g)].map(
                            ([, key]) => [key, storage[key]],
                        ),
                    ),
                    getCaptureExclusions: async () => ({
                        hostnames: [],
                        urlPrefixes: [],
                    }),
                },
                '../background/serverUrl': {
                    parseServerPort: () => undefined,
                    serverBaseUrl: () => 'http://127.0.0.1:5600',
                },
                '../background/helpers': {
                    detectBrowser: () => target,
                    getBrowser: async () => target,
                    getReferrerPermissions: () => ({
                        permissions: ['scripting'],
                    }),
                },
                '../config': { targetBrowser: target },
                '../capture-exclusions': { parseExclusionLines: () => [] },
            })[name],
    })
    document.emit('DOMContentLoaded')
    await settled()
    const button = nodes['#tabGroupsToggle']
    return {
        state,
        button,
        option: nodes['#tabGroupsOption'],
        async click() {
            button.emit('click', {})
            await settled()
        },
        async save() {
            nodes.form.emit('submit', {
                preventDefault() {},
                target: nodes.form,
            })
            await settled()
            assert.equal(state.reloads, 1, 'saving must reach the reload')
        },
    }
}

test('Chrome: the button asks, and its label follows the permission', async () => {
    const page = await openSettings({ target: 'chrome' })
    assert.equal(page.button.textContent, 'Record tab groups')
    await page.click()
    assert.equal(page.state.requests, 1)
    assert.equal(page.state.granted, true, 'granted without Save')
    assert.equal(page.button.textContent, 'Stop recording tab groups')
})

test('Chrome: a refusal leaves it off', async () => {
    const page = await openSettings({ target: 'chrome', answer: false })
    await page.click()
    assert.equal(page.state.granted, false)
    assert.equal(page.button.textContent, 'Record tab groups')
})

test('Chrome: stopping removes the permission at once', async () => {
    const page = await openSettings({ target: 'chrome', granted: true })
    assert.equal(page.button.textContent, 'Stop recording tab groups')
    await page.click()
    assert.equal(page.state.granted, false, 'removed without Save')
    assert.equal(page.button.textContent, 'Record tab groups')
})

test('Chrome: a failed removal is caught and the label stays true', async () => {
    const page = await openSettings({
        target: 'chrome',
        granted: true,
        removable: false,
    })
    await page.click()
    assert.equal(page.state.removals, 1)
    assert.equal(page.button.textContent, 'Stop recording tab groups')
})

test('Chrome: saving never touches the permission', async () => {
    const page = await openSettings({ target: 'chrome', granted: true })
    await page.save()
    assert.equal(page.state.removals, 0)
    assert.equal(page.state.granted, true)
})

for (const target of ['firefox', 'safari']) {
    test(`${target}: the option is hidden and the permission untouched`, async () => {
        const page = await openSettings({ target, granted: true })
        assert.equal(page.option.hidden, true)
        await page.save()
        assert.equal(page.state.removals, 0)
    })
}
