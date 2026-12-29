import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseHTML } from 'linkedom'

import { applyI18n, t } from '../src/i18n.ts'
import { connectionHint } from '../src/popup/connectionHint.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const EN_PATH = join(ROOT, 'public/_locales/en/messages.json')
const ZH_PATH = join(ROOT, 'public/_locales/zh_CN/messages.json')
const MANIFEST_PATH = join(ROOT, 'src/manifest.json')

const enMessages = JSON.parse(readFileSync(EN_PATH, 'utf8'))
const zhMessages = JSON.parse(readFileSync(ZH_PATH, 'utf8'))
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))

const IDENTICAL_OK = new Set(['connectionHintServerDefault'])

function walkFiles(dir, ext) {
    const out = []
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) out.push(...walkFiles(full, ext))
        else if (full.endsWith(ext)) out.push(full)
    }
    return out
}

function placeholdersOf(text) {
    return [...text.matchAll(/(?<!\$)\$(\d+)/g)].map((m) => m[1]).sort()
}

function createFakeBrowserI18n(messages, uiLanguage) {
    return {
        getUILanguage: () => uiLanguage,
        getMessage: (key, substitutions) => {
            const entry = messages[key]
            if (!entry) return ''
            const args =
                substitutions === undefined
                    ? []
                    : Array.isArray(substitutions)
                      ? substitutions
                      : [substitutions]
            return entry.message.replace(/\$(\d+|\$)/g, (_, token) => {
                if (token === '$') return '$'
                const idx = Number(token) - 1
                return idx >= 0 && idx < args.length ? args[idx] : ''
            })
        },
    }
}

const originalBrowser = globalThis.browser
afterEach(() => {
    if (originalBrowser === undefined) delete globalThis.browser
    else globalThis.browser = originalBrowser
})

describe('WebExtension locale catalogs (en & zh_CN)', () => {
    it('en and zh_CN have identical key sets and matching placeholders', () => {
        const enKeys = Object.keys(enMessages).sort()
        const zhKeys = Object.keys(zhMessages).sort()
        assert.deepEqual(zhKeys, enKeys)

        for (const key of enKeys) {
            assert.equal(typeof enMessages[key].message, 'string', `en.${key}`)
            assert.equal(
                typeof zhMessages[key].message,
                'string',
                `zh_CN.${key}`,
            )
            assert.ok(enMessages[key].message.length > 0, `empty en.${key}`)
            assert.ok(zhMessages[key].message.length > 0, `empty zh_CN.${key}`)
            assert.deepEqual(
                placeholdersOf(zhMessages[key].message),
                placeholdersOf(enMessages[key].message),
                `placeholder mismatch for ${key}`,
            )
            if (!IDENTICAL_OK.has(key)) {
                assert.notEqual(
                    zhMessages[key].message,
                    enMessages[key].message,
                    `untranslated zh_CN.${key}`,
                )
            }
        }
    })

    it('every key referenced in HTML, TS, and manifest exists and has no orphans', () => {
        const referenced = new Set()

        for (const match of JSON.stringify(manifest).matchAll(
            /__MSG_([A-Za-z0-9_]+)__/g,
        )) {
            referenced.add(match[1])
        }

        for (const file of walkFiles(join(ROOT, 'src'), '.html')) {
            const html = readFileSync(file, 'utf8')
            for (const match of html.matchAll(
                /data-i18n(?:-(?:placeholder|title|aria-label|rich))?="([A-Za-z0-9_]+)"/g,
            )) {
                referenced.add(match[1])
            }
        }

        for (const file of walkFiles(join(ROOT, 'src'), '.ts')) {
            const src = readFileSync(file, 'utf8')
            for (const match of src.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'/g)) {
                referenced.add(match[1])
            }
        }

        const defined = new Set(Object.keys(enMessages))
        const missing = [...referenced].filter((k) => !defined.has(k)).sort()
        const unused = [...defined].filter((k) => !referenced.has(k)).sort()

        assert.deepEqual(missing, [], `missing keys: ${missing.join(', ')}`)
        assert.deepEqual(unused, [], `unused keys: ${unused.join(', ')}`)
    })

    it('manifest declares default_locale and keeps the brand name for Safari Xcode', () => {
        assert.equal(manifest.default_locale, 'en')
        assert.equal(manifest.name, 'ActivityWatch Web Watcher')
        assert.equal(manifest.description, '__MSG_extensionDescription__')
    })
})

describe('i18n runtime helper and Simplified Chinese rendering', () => {
    it('substitutes positional args without re-interpolating user text', () => {
        assert.equal(
            t('missingKey', 'Hello $1 and $2 ($$)', ['$2', 'World']),
            'Hello $2 and World ($)',
        )
    })

    it('keeps html lang as en when browser locale falls back to default catalog', () => {
        globalThis.browser = {
            i18n: createFakeBrowserI18n(enMessages, 'fr-FR'),
        }
        const html = readFileSync(join(ROOT, 'src/consent/index.html'), 'utf8')
        const { document } = parseHTML(html)

        applyI18n(document)

        assert.equal(document.documentElement.lang, 'en')
        assert.equal(document.querySelector('h1').textContent, 'Privacy Notice')
    })

    it('localizes consent dialog in zh_CN', () => {
        globalThis.browser = {
            i18n: createFakeBrowserI18n(zhMessages, 'zh-CN'),
        }
        const html = readFileSync(join(ROOT, 'src/consent/index.html'), 'utf8')
        const { document } = parseHTML(html)

        applyI18n(document)

        assert.equal(document.documentElement.lang, 'zh-CN')
        assert.equal(
            document.querySelector('title').textContent,
            'ActivityWatch 隐私同意书',
        )
        assert.equal(document.querySelector('h1').textContent, '隐私声明')
        assert.equal(
            document.getElementById('consent-refused').textContent,
            '移除 ActivityWatch 扩展',
        )
        assert.equal(
            document.getElementById('consent-given').textContent,
            '同意本地离线数据收集',
        )
    })

    it('localizes popup HTML in zh_CN while preserving interactive slot nodes', () => {
        globalThis.browser = {
            i18n: createFakeBrowserI18n(zhMessages, 'zh-CN'),
        }
        const html = readFileSync(join(ROOT, 'src/popup/index.html'), 'utf8')
        const { document } = parseHTML(html)
        const dismissBefore = document.getElementById('support-nudge-dismiss')

        applyI18n(document)

        assert.equal(document.documentElement.lang, 'zh-CN')
        assert.equal(
            document.querySelector('#webui-link b').textContent,
            '打开网页界面',
        )
        assert.equal(
            document.getElementById('settings-btn').getAttribute('title'),
            '设置',
        )
        const warning = document.getElementById('shared-bucket-warning')
        assert.match(warning.textContent, /你的浏览器使用时长未被统计/)
        assert.equal(warning.querySelectorAll('b').length, 2)
        assert.equal(
            document.getElementById('support-nudge-dismiss'),
            dismissBefore,
            'existing button node reference must be preserved',
        )
        assert.equal(dismissBefore.getAttribute('title'), '关闭')
        assert.equal(dismissBefore.getAttribute('aria-label'), '关闭支持提示')
        assert.match(
            document.querySelector('[data-i18n-rich="popupReportBugs"]')
                .textContent,
            /如果你发现此监听器的任何问题，请在此处反馈。/,
        )
    })

    it('localizes settings HTML in zh_CN without removing checkboxes or code slots', () => {
        globalThis.browser = {
            i18n: createFakeBrowserI18n(zhMessages, 'zh-CN'),
        }
        const html = readFileSync(join(ROOT, 'src/settings/index.html'), 'utf8')
        const { document } = parseHTML(html)

        applyI18n(document)

        assert.equal(document.documentElement.lang, 'zh-CN')
        assert.equal(
            document.querySelector('title').textContent,
            'ActivityWatch 设置',
        )
        assert.equal(
            document.getElementById('hostname').getAttribute('placeholder'),
            '自动向 ActivityWatch 获取',
        )
        assert.ok(
            document.getElementById('showDomainTime'),
            'checkbox inside label must remain intact',
        )
        assert.equal(
            document.querySelector('#domainTimeOption span').textContent,
            '在弹窗中显示当前网站的今日使用时长',
        )
        const apiKeyHint = document.getElementById('apiKeyHint')
        assert.equal(
            apiKeyHint.textContent,
            '可在 aw-server-rust/config.toml 中的 [auth] api_key 下找到',
        )
        assert.equal(apiKeyHint.querySelectorAll('code').length, 2)
        assert.equal(
            document.querySelector('button[type="submit"]').textContent,
            '保存',
        )
    })

    it('localizes connectionHint messages in zh_CN', () => {
        globalThis.browser = {
            i18n: createFakeBrowserI18n(zhMessages, 'zh-CN'),
        }
        assert.match(
            connectionHint('http://127.0.0.1:5600', false, 0, true),
            /尚未开始记录：扩展正在等待你的同意/,
        )
        assert.match(
            connectionHint('http://127.0.0.1:5600', false, 0),
            /无法连接到 ActivityWatch（http:\/\/127\.0\.0\.1:5600）/,
        )
        assert.match(
            connectionHint('http://127.0.0.1:5600', false, 401),
            /需要 API 密钥（HTTP 401）/,
        )
        assert.match(
            connectionHint('http://127.0.0.1:5600', false, 403),
            /拒绝了此扩展的请求（HTTP 403）/,
        )
        assert.equal(
            connectionHint('http://127.0.0.1:5600', false, 502),
            'ActivityWatch（http://127.0.0.1:5600） 返回了 HTTP 502。',
        )
    })
})
