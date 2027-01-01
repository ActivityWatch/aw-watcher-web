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

const template = JSON.parse(
    await readFile(new URL('../src/manifest.json', import.meta.url), 'utf8'),
)

// What Chrome gets: a key without a prefix goes to every browser, and
// "{{chrome}}." keys go to Chrome only.
const chrome = (key) => [
    ...(template[key] ?? []),
    ...(template[`{{chrome}}.${key}`] ?? []),
]

test('Chrome gets no permission that turns the extension off on update', () => {
    assert.deepEqual(chrome('permissions').sort(), [
        'activeTab',
        'alarms',
        'notifications',
        'offscreen',
        // Adds no warning (Chromium 161, compared as described above).
        'scripting',
        'storage',
        'tabs',
    ])
    assert.deepEqual(chrome('host_permissions'), ['<all_urls>'])
})

// Tried in Chromium 156: a profile that 0.6.1 turned off, and that 0.6.2 turned
// on again, stays on when "tabGroups" comes back as optional. A profile that
// goes from 0.6.1 straight to such a version stays off.
test('Chrome asks for tabGroups only when the user wants it', () => {
    assert.deepEqual(chrome('optional_permissions'), ['tabGroups'])
})
