/**
 * Chromium content script that appends the page's URL (or just its domain) to
 * document.title, which Chromium uses as the OS window title. Registered at
 * runtime by the background script only while the setting is enabled.
 */
import { CaptureExclusions, isCaptureExcluded } from '../capture-exclusions'
import {
  DOMAIN_ONLY_KEY,
  EXCLUSIONS_KEY,
  URL_CHANGED_MESSAGE,
  URL_IN_TITLE_KEY,
  titleSuffix,
  titleToken,
  WRITTEN_TITLE_ATTR,
} from '../urlInTitle'

type Controller = { isOrphaned: () => boolean; stop: () => void }
type Written = { title: string; suffix: string }
const globals = globalThis as typeof globalThis & {
  __awUrlInTitle?: Controller
}

const chrome = (globalThis as any).chrome

const ORPHAN_CHECK_MS = 2000
// How many of our own titles to remember, for pages that put one back.
const MAX_REMEMBERED = 50

function start(): Controller | undefined {
  if (chrome?.extension?.inIncognitoContext) return
  if (!location.hostname) return
  const root = document.documentElement

  // After the extension is reloaded, disabled or removed, scripts it injected
  // keep running but their runtime loses its id.
  const runtime = chrome?.runtime
  const isOrphaned = () => !runtime?.id

  // Undefined until read from storage; nothing is written before then.
  let domainOnly: boolean | undefined
  let exclusions: CaptureExclusions = { hostnames: [], urlPrefixes: [] }
  // Set by stop(), so late callbacks (e.g. a storage read still in flight
  // when the option is turned off) can't write the URL back.
  let stopped = false

  const lastWritten = (): Written | null => {
    try {
      const written = JSON.parse(root.getAttribute(WRITTEN_TITLE_ATTR) ?? '')
      return typeof written?.title === 'string' &&
        typeof written?.suffix === 'string' &&
        written.title.endsWith(written.suffix)
        ? written
        : null
    } catch {
      return null
    }
  }

  // Titles we wrote in this document, oldest first, with their suffix.
  const remembered = new Map<string, string>()
  const remember = ({ title, suffix }: Written) => {
    remembered.delete(title)
    remembered.set(title, suffix)
    if (remembered.size > MAX_REMEMBERED)
      remembered.delete(remembered.keys().next().value!)
  }

  // The longest title we wrote that the given one ends with, e.g. behind an
  // unread count, but not from the middle of a word: "Data - x" is not our
  // "a - x". Text after our URL can't be told from a longer address, so that
  // is not accepted here.
  const restoredTitle = (title: string): Written | null => {
    let found: Written | null = null
    for (const [ours, suffix] of remembered) {
      if (!title.endsWith(ours)) continue
      if (/[\p{L}\p{N}]$/u.test(title.slice(0, -ours.length))) continue
      if (ours.length > (found?.title.length ?? 0))
        found = { title: ours, suffix }
    }
    return found
  }

  // The title restoreTitle() left. Our write there runs the observer once more,
  // and the page's own title may look like one of ours, so it must not lose
  // text a second time.
  let cleaned: string | undefined

  // The page's own title. If the page built its current title from the one we
  // wrote (e.g. prefixing an unread count, or appending to it), put its own
  // title back in place of ours. Pages also save a title, show another and put
  // the saved one back (blinking "New message" titles), so earlier ones count
  // too. Anything else is page-authored, including text that happens to look
  // like our suffix.
  const pageTitle = () => {
    const title = document.title
    if (title === cleaned) return title
    // First, because the last title can be the start of an earlier one.
    const restored = restoredTitle(title)
    if (restored) return title.slice(0, -restored.suffix.length)
    const written = lastWritten()
    if (!written || !title.includes(written.title)) return title
    const own = written.title.slice(0, -written.suffix.length)
    return title.replace(written.title, () => own)
  }

  let observedHead: HTMLHeadElement | null = null
  const observe = () => {
    observer.disconnect()
    // Direct children of <html>, to notice the page replacing <head>.
    observer.observe(root, { childList: true })
    observedHead = document.head
    if (!observedHead) return
    // All of <head> rather than just <title>, so we also catch pages that
    // replace or remove the <title> element.
    observer.observe(observedHead, {
      childList: true,
      subtree: true,
      characterData: true,
    })
  }

  const restoreTitle = () => {
    const own = pageTitle()
    if (own !== document.title) document.title = own
    root.removeAttribute(WRITTEN_TITLE_ATTR)
    cleaned = document.title
  }

  const apply = () => {
    if (stopped) return
    if (isOrphaned()) {
      stop()
      return
    }
    if (domainOnly === undefined) return
    if (document.head !== observedHead) observe()
    // Window watchers would otherwise record the address of a page that this
    // extension must not record. In-page navigation can lead into one.
    if (isCaptureExcluded(location.href, exclusions)) {
      restoreTitle()
      return
    }
    const suffix = titleSuffix(titleToken(location, domainOnly))
    const written = lastWritten()
    // Skipping our own write is what stops it from re-triggering us.
    if (written?.title === document.title && written.suffix === suffix) return

    const own = pageTitle()
    // Chrome already falls back to showing the URL for untitled pages.
    if (!own) {
      root.removeAttribute(WRITTEN_TITLE_ATTR)
      return
    }
    document.title = own + suffix
    // Read back, since the title getter normalizes whitespace.
    const ours = { title: document.title, suffix }
    root.setAttribute(WRITTEN_TITLE_ATTR, JSON.stringify(ours))
    remember(ours)
    cleaned = undefined
  }

  const observer = new MutationObserver(apply)

  // Single-page apps change the URL (pushState, fragments) without a new
  // document, so reapply when the current history entry changes. Browsers
  // without the Navigation API fire no event for pushState/replaceState, so
  // the background also relays the browser's URL updates as a message.
  // A page kept in the back/forward cache is not reachable by the background's
  // disable cleanup, so it can return still carrying our suffix. Re-read the
  // setting when it does and undo the write if the option has been turned off.
  const onPageShow = (pageEvent: PageTransitionEvent) => {
    if (!pageEvent?.persisted) return
    if (isOrphaned()) {
      // The extension reloaded while this document sat in the back/forward
      // cache. The runtime is gone, so chrome.storage throws synchronously and
      // no background cleanup can reach us. Undo our write from the DOM marker
      // instead of leaving the URL in the restored title.
      stop()
      return
    }
    chrome?.storage?.local
      ?.get(URL_IN_TITLE_KEY)
      .then((items: Record<string, unknown>) => {
        if (stopped || items?.[URL_IN_TITLE_KEY]) return
        stop()
      })
      .catch(() => undefined)
  }

  const navigation = (globalThis as any).navigation
  navigation?.addEventListener?.('currententrychange', apply)
  globalThis.addEventListener?.('hashchange', apply)
  globalThis.addEventListener?.('popstate', apply)
  globalThis.addEventListener?.('pageshow', onPageShow)
  const onMessage = (message: unknown) => {
    if ((message as { type?: string })?.type === URL_CHANGED_MESSAGE) apply()
  }
  chrome?.runtime?.onMessage?.addListener(onMessage)

  const onStorageChanged = (changes: Record<string, unknown>, area: string) => {
    if (area !== 'local') return
    if (
      URL_IN_TITLE_KEY in changes &&
      !(changes[URL_IN_TITLE_KEY] as { newValue?: unknown } | undefined)
        ?.newValue
    ) {
      // The background's disable cleanup injects into every tab, but it can
      // miss a document (prerendered, mid-navigation, or one whose injection
      // failed). React to the setting so a live script cannot keep adding the
      // suffix, and with it the URL, after the option is turned off.
      stop()
      return
    }
    if (!(DOMAIN_ONLY_KEY in changes) && !(EXCLUSIONS_KEY in changes)) return
    readMode()
  }
  // Only the newest read may apply, so overlapping reads can't restore an
  // older mode.
  let latestRead = 0
  const readMode = () => {
    const read = ++latestRead
    chrome?.storage?.local
      ?.get([DOMAIN_ONLY_KEY, EXCLUSIONS_KEY])
      .then((items: Record<string, unknown>) => {
        if (stopped || read !== latestRead) return
        domainOnly = Boolean(items[DOMAIN_ONLY_KEY])
        exclusions = {
          hostnames: [],
          urlPrefixes: [],
          ...(items[EXCLUSIONS_KEY] as Partial<CaptureExclusions> | undefined),
        }
        apply()
      })
      .catch(() => undefined)
  }
  chrome?.storage?.onChanged?.addListener(onStorageChanged)

  // Chromium tells a script nothing when its extension is disabled or removed,
  // and an idle page runs none of the callbacks above. Look for it, or the URL
  // stays in the title until the page is reloaded.
  const orphanCheck = setInterval(() => {
    if (isOrphaned()) stop()
  }, ORPHAN_CHECK_MS)

  const stopListening = () => {
    clearInterval(orphanCheck)
    observer.disconnect()
    navigation?.removeEventListener?.('currententrychange', apply)
    globalThis.removeEventListener?.('hashchange', apply)
    globalThis.removeEventListener?.('popstate', apply)
    globalThis.removeEventListener?.('pageshow', onPageShow)
    try {
      chrome?.storage?.onChanged?.removeListener(onStorageChanged)
      chrome?.runtime?.onMessage?.removeListener(onMessage)
    } catch {
      // Orphaned scripts can no longer reach extension APIs.
    }
  }

  const stop = () => {
    stopped = true
    stopListening()
    restoreTitle()
    delete globals.__awUrlInTitle
  }

  observe()
  readMode()

  return { isOrphaned, stop }
}

// Scripts injected into already-open tabs may share this isolated world with
// an earlier copy. Keep a live one; replace one orphaned by a reload.
const existing = globals.__awUrlInTitle
if (!existing || existing.isOrphaned()) {
  // Stop the old copy first, so it can't undo what the new one writes.
  existing?.stop()
  globals.__awUrlInTitle = start()
}
