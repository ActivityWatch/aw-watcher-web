// Thin wrapper over WebExtension browser.i18n / chrome.i18n that falls back to
// the inline English string when running outside an extension runtime (e.g.
// Node unit tests). Reads globalThis directly so callers imported by Node tests
// never pull in webextension-polyfill.

interface BrowserI18n {
  getMessage?: (
    messageName: string,
    substitutions?: string | string[],
  ) => string
  getUILanguage?: () => string
}

function getBrowserI18n(): BrowserI18n | undefined {
  const g = globalThis as {
    browser?: { i18n?: BrowserI18n }
    chrome?: { i18n?: BrowserI18n }
  }
  return g.browser?.i18n ?? g.chrome?.i18n
}

function formatFallback(
  template: string,
  substitutions?: string | string[],
): string {
  const args =
    substitutions === undefined
      ? []
      : Array.isArray(substitutions)
        ? substitutions
        : [substitutions]
  return template.replace(/\$(\d+|\$)/g, (_, token: string) => {
    if (token === '$') return '$'
    const idx = Number(token) - 1
    return idx >= 0 && idx < args.length ? args[idx] : ''
  })
}

export function getMessage(
  key: string,
  substitutions?: string | string[],
): string {
  try {
    const msg = getBrowserI18n()?.getMessage?.(key, substitutions)
    return msg || ''
  } catch {
    return ''
  }
}

export function t(
  key: string,
  fallback: string,
  substitutions?: string | string[],
): string {
  const msg = getMessage(key, substitutions)
  if (msg) return msg
  return formatFallback(fallback, substitutions)
}

export function getUiLanguage(): string | undefined {
  try {
    const lang = getBrowserI18n()?.getUILanguage?.()
    return lang || undefined
  } catch {
    return undefined
  }
}

// Rebuild an element containing inline markup slots (e.g. <code>, <a>, <b>)
// using only Text nodes and existing Element references — no innerHTML.
function applyRichMessage(doc: Document, el: Element, key: string): void {
  const slots = new Map<number, Element>()
  let maxSlot = -1
  for (const child of Array.from(el.querySelectorAll('[data-i18n-slot]'))) {
    const idx = Number(child.getAttribute('data-i18n-slot'))
    if (Number.isInteger(idx) && idx >= 0) {
      slots.set(idx, child)
      if (idx > maxSlot) maxSlot = idx
    }
  }
  if (maxSlot < 0) return

  const tokens = Array.from(
    { length: maxSlot + 1 },
    (_, i) => `@@AW_I18N_SLOT_${i}@@`,
  )
  const msg = getMessage(key, tokens)
  if (!msg) return

  const parts = msg.split(/(@@AW_I18N_SLOT_\d+@@)/)
  while (el.firstChild) {
    el.removeChild(el.firstChild)
  }
  for (const part of parts) {
    if (!part) continue
    const match = /^@@AW_I18N_SLOT_(\d+)@@$/.exec(part)
    if (match) {
      const node = slots.get(Number(match[1]))
      if (node) el.appendChild(node)
    } else {
      el.appendChild(doc.createTextNode(part))
    }
  }
}

export function applyI18n(doc: Document): void {
  if (typeof doc.querySelectorAll !== 'function') return

  const uiLang = getUiLanguage()
  if (uiLang && doc.documentElement) {
    doc.documentElement.lang = uiLang
  }

  for (const el of Array.from(doc.querySelectorAll('[data-i18n]'))) {
    const key = el.getAttribute('data-i18n')
    if (!key) continue
    const msg = getMessage(key)
    if (msg) el.textContent = msg
  }

  for (const el of Array.from(
    doc.querySelectorAll('[data-i18n-placeholder]'),
  )) {
    const key = el.getAttribute('data-i18n-placeholder')
    if (!key) continue
    const msg = getMessage(key)
    if (msg) el.setAttribute('placeholder', msg)
  }

  for (const el of Array.from(doc.querySelectorAll('[data-i18n-title]'))) {
    const key = el.getAttribute('data-i18n-title')
    if (!key) continue
    const msg = getMessage(key)
    if (msg) el.setAttribute('title', msg)
  }

  for (const el of Array.from(doc.querySelectorAll('[data-i18n-aria-label]'))) {
    const key = el.getAttribute('data-i18n-aria-label')
    if (!key) continue
    const msg = getMessage(key)
    if (msg) el.setAttribute('aria-label', msg)
  }

  for (const el of Array.from(doc.querySelectorAll('[data-i18n-rich]'))) {
    const key = el.getAttribute('data-i18n-rich')
    if (!key) continue
    applyRichMessage(doc, el, key)
  }
}
