// Chrome turns an installed extension off when an update adds a permission that
// has its own warning, and leaves it off until the user accepts. Version 0.6.1
// did that by adding "tabGroups".
//
// Before adding a permission here, compare the warnings of the old and the new
// manifest with chrome.management.getPermissionWarningsByManifest().
//
// Run with: node --test tests/manifest-permissions.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const manifest = JSON.parse(
    await readFile(new URL('../src/manifest.json', import.meta.url), 'utf8'),
)

test('Chrome gets no permission that turns the extension off on update', () => {
    assert.deepEqual(manifest['{{chrome}}.permissions'].toSorted(), [
        'activeTab',
        'alarms',
        'notifications',
        'offscreen',
        'storage',
        'tabs',
    ])
    assert.deepEqual(manifest['{{chrome}}.host_permissions'], ['<all_urls>'])
})

// A profile that 0.6.1 turned off still counts "tabGroups" as active. Declaring
// it optional keeps that profile off; leaving it out turns it back on.
test('Chrome does not declare tabGroups as optional either', () => {
    const optional = manifest['{{chrome}}.optional_permissions'] ?? []
    assert.ok(!optional.includes('tabGroups'))
})
