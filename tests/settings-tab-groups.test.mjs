// The "Tab groups" setting is the optional permission itself. Runs the real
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
        '#tabGroupsEnabled',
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
    const box = nodes['#tabGroupsEnabled']
    return {
        state,
        box,
        option: nodes['#tabGroupsOption'],
        async tick(checked) {
            box.checked = checked
            box.emit('change', { target: box })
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

test('Chrome: ticking asks, and saving keeps the permission', async () => {
    const page = await openSettings({ target: 'chrome' })
    assert.equal(page.box.checked, false)
    await page.tick(true)
    await page.save()
    assert.equal(page.state.requests, 1)
    assert.equal(page.state.granted, true)
})

test('Chrome: a refusal unticks the box', async () => {
    const page = await openSettings({ target: 'chrome', answer: false })
    await page.tick(true)
    assert.equal(page.box.checked, false)
})

test('Chrome: unticking and saving gives the permission back', async () => {
    const page = await openSettings({ target: 'chrome', granted: true })
    assert.equal(page.box.checked, true)
    await page.tick(false)
    assert.equal(page.state.granted, true, 'nothing changes before Save')
    await page.save()
    assert.equal(page.state.granted, false)
})

test('Chrome: the other settings are saved if the removal fails', async () => {
    const page = await openSettings({
        target: 'chrome',
        granted: true,
        removable: false,
    })
    await page.tick(false)
    await page.save()
    assert.equal(page.state.removals, 1)
})

for (const target of ['firefox', 'safari']) {
    test(`${target}: the option is hidden and the permission untouched`, async () => {
        const page = await openSettings({ target, granted: true })
        assert.equal(page.option.hidden, true)
        await page.save()
        assert.equal(page.state.removals, 0)
    })
}
