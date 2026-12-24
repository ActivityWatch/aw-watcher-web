// Which bucket each heartbeat goes to when browser profiles are named (#291).
// Runs the real heartbeat and client modules with synthetic browser storage.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import deepEqual from 'deep-equal'
import * as punycode from 'punycode.js'
import ts from 'typescript'

function loadSource(path, mocks) {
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
            URL,
        },
    )
    return exports
}

function setup(initialState) {
    const state = { enabled: true, browserName: 'chrome', ...initialState }
    const tab = { id: 1, url: 'https://example.com/', title: 'Example' }
    const sent = []
    const storage = {
        getEnabled: async () => state.enabled,
        getProfileName: async () => state.profileName,
        getHeartbeatData: async () => state.heartbeatData,
        setHeartbeatData: async (data) => {
            state.heartbeatData = data
        },
        getHostname: async () => state.hostname,
        getSyncStatus: async () => ({ success: true }),
        setSyncStatus: async () => {},
    }
    const config = {
        heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 },
    }
    const helpers = {
        getActiveWindowTab: async () => tab,
        getTab: async () => tab,
        getTabs: async () => [tab],
        getTabGroup: async () => undefined,
        getBrowser: async () => state.browserName,
        emitNotification() {},
        logHttpError() {},
    }
    const client = loadSource('background/client.ts', {
        '../config': config,
        'aw-client': { AWClient: class {} },
        'p-retry': (fn) => fn(),
        './helpers': helpers,
        '../storage': storage,
    })
    const heartbeat = loadSource('background/heartbeat.ts', {
        'webextension-polyfill': {},
        '../config': config,
        'aw-client': { AWClient: class {} },
        'deep-equal': deepEqual,
        'punycode.js': punycode,
        './helpers': helpers,
        './client': client,
        '../storage': storage,
    })
    const awClient = {
        heartbeat: async (bucketId, _pulsetime, event) => {
            sent.push([bucketId, event.data.profile])
        },
    }
    return {
        state,
        sent,
        getBucketId: client.getBucketId,
        beat: () => heartbeat.sendInitialHeartbeat(awClient),
    }
}

test('without a profile name the bucket id is unchanged', async () => {
    const { sent, beat } = setup({ hostname: 'pc' })
    await beat()
    assert.deepEqual(sent, [['aw-watcher-web-chrome_pc', undefined]])
})

test('a named profile sends to its own bucket', async () => {
    const { sent, beat } = setup({ hostname: 'pc', profileName: 'Work' })
    await beat()
    assert.deepEqual(sent, [['aw-watcher-web-chrome_pc~Work', 'Work']])
})

test('after a rename the old data is closed in the old bucket', async () => {
    const { state, sent, beat } = setup({ hostname: 'pc', profileName: 'Work' })
    await beat()
    state.profileName = 'Home'
    await beat()
    assert.deepEqual(sent, [
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
        ['aw-watcher-web-chrome_pc~Work', 'Work'],
        ['aw-watcher-web-chrome_pc~Home', 'Home'],
    ])
})

test('named profiles stay apart when the hostname is unknown', async () => {
    const { getBucketId } = setup({})
    assert.equal(await getBucketId(), 'aw-watcher-web-chrome')
    assert.equal(await getBucketId('Work'), 'aw-watcher-web-chrome_~Work')
})

test('any profile name gives a URL-safe id, and different names differ', async () => {
    const { getBucketId } = setup({ hostname: 'pc' })
    assert.equal(
        await getBucketId('Kund Å 1.2'),
        'aw-watcher-web-chrome_pc~Kund Å 1.2',
    )
    const names = ['a/b', 'a?b', 'a#b', 'a%b', 'a"b', 'a\\b', 'a~b', '🏠', '🏢']
    const ids = await Promise.all(names.map((name) => getBucketId(name)))
    assert.equal(new Set(ids).size, names.length)
    for (const id of ids) assert.doesNotMatch(id, /[/?#%"\\]/)
})

test('a named profile never shares a bucket with another hostname', async () => {
    const named = setup({ hostname: 'pc' })
    const otherHost = setup({ hostname: 'pc_Work' })
    const noHost = setup({})
    const ids = await Promise.all([
        named.getBucketId('Work'),
        otherHost.getBucketId(),
        noHost.getBucketId('pc_Work'),
    ])
    assert.equal(new Set(ids).size, 3)
})
