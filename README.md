# aw-watcher-web

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/nglaklhklhcoonedhgnpgddginnjdadi.svg)][chrome]
[![Mozilla Add-on](https://img.shields.io/amo/v/aw-watcher-web.svg)][firefox]

A cross-browser WebExtension that serves as a web browser watcher for [ActivityWatch][activitywatch].

It enables detailed browser tracking by recording the active tab's title, URL,
audible state, and incognito state. Without it, ActivityWatch can usually only
see the browser window title from desktop window watchers. A change in the active
tab's audible state triggers a heartbeat.

Grouped tabs can include optional `tab_group` (the group name, including an empty
name) and `tab_group_color` fields. This needs the `tabGroups` permission, which
the extension does not currently request, so no browser records them today: Chrome
turns an installed extension off when an update adds that permission, until the
user accepts it. Ungrouped tabs and browsers without that API omit both fields. Group names and colors are sampled with each heartbeat, so renaming a
group appears by the next normal heartbeat; moving a tab between groups also
triggers an update. As with tab titles and URLs, group names may contain sensitive
information and are recorded in your local ActivityWatch data. These fields capture
context only: they do not automatically create categories or task reports.

An optional `referrer` field records the page's `document.referrer`, i.e. the
page you came from. It is off by default; enable **Referrer** in the
extension settings. Enabling it asks for an optional permission to read the
referrer from pages: `scripting` on Chrome and Safari (which already have host
access) and access to all websites on Firefox. Unticking the setting and saving
removes the permission again. The field is omitted when a page has no referrer
or cannot be scripted (browser-internal pages, extension stores, some PDF
viewers). Browsers usually shorten cross-site referrers to the origin, but
same-site referrers can include full paths and query strings, so treat this
field like the URL itself: it may contain sensitive information. When only
the host of URLs is recorded, the referrer is shortened in the same way.

**Learn more:** [Watchers][docs-watchers] • [Architecture][docs-architecture] •
[Buckets and events][docs-buckets-and-events]

## Time on the current site

Enable **Show time on the current site today in the popup** in the extension's
settings to see recorded time for the active tab's exact hostname since local
midnight. The option is off by default. It makes one server query when the popup
opens, not a background polling loop.

The total is what the web UI counts for this browser: the time its window was in
front with the site open while you were not away, so it needs the window and AFK
watchers on the same computer. It uses this browser's bucket across profiles,
includes all ports on the hostname, and keeps subdomains separate. Internal
pages and non-HTTP(S) URLs do not show a total. If the server or a bucket is
unavailable, the popup shows an unavailable message rather than a misleading
zero.

The option is not offered in Firefox: recent aw-server releases restrict the
built-in `moz-extension://*` allowance to watcher writes and server info, so the
popup could not query.

Developer checks: `make test-fast` and `make typecheck`.

## Background media capture (experimental, opt-in)

In extension settings, enable **Track audible background tabs** to record the
URLs and titles of audible non-incognito tabs outside the captured foreground
tab. This is off by default and records metadata, not audio content. Selected
tabs in other windows are included even if the browser calls them `active`.

The separate `aw-watcher-web-media-{browser}_{hostname}` bucket (hostname suffix
omitted when unknown) has type `web.tab.audible`. Each event contains one set:

```json
{
    "tabs": [
        { "tabId": 18, "url": "https://example.org/video", "title": "Video" },
        {
            "tabId": 42,
            "url": "https://example.org/podcast",
            "title": "Podcast"
        }
    ]
}
```

Records are sorted by numeric `tabId`, so simultaneous playback is one state,
not alternating per-tab heartbeats. IDs are local to a browser session, not
stable across restarts/devices. Incognito tabs and tabs missing URL/title are
excluded, as are tabs matching your capture exclusion rules. An empty set is
`{"tabs": []}`. Foreground event data is unchanged.

Capture uses the existing initial/minute alarm cadence and 80-second pulsetime.
Unchanged consecutive sets extend duration; a changed/empty set starts a new
state at its observation timestamp. There is no backfilled previous-state pulse.
Starts/stops may be noticed up to one sampling interval late; browser alarm
scheduling can delay samples further, and short playback between samples can be
missed. Muted/video-only playback and OS audio are not detected. Turning this off
(or disabling capture) attempts one empty state after an acknowledged nonempty
set; unavailable servers do not trigger endless retries. If clearing fails or
the worker has restarted, old duration remains bounded by the last successful
sample. Restart queries fresh state rather than replaying tab metadata.

This proposed event type is **not yet integrated with ActivityWatch queries or
the dashboard** and does not override AFK/idle detection. Audio is not proof of
attention. A store release and downstream integration are separate work.

## Installation

### Official Releases

Install from official stores:

- [Chrome Web Store][chrome]
- [Firefox Add-ons][firefox]

#### Firefox for Android

Firefox for Android 120 and newer is supported. When using the extension with
ActivityWatch for Android, copy the key from **Misc > API Authentication** into
the extension settings. Events are then written to the on-device ActivityWatch
server at `127.0.0.1:5600`.

The Android extension records browser tab activity. Desktop-only signals such
as application focus and system AFK state come from separate ActivityWatch
watchers and are not available from the browser extension.

### Development Build

Download the latest development build from our [GitHub Actions][gh-actions]:

1. Click on the latest successful workflow run
2. Scroll down to "Artifacts"
3. Download either `firefox.zip` or `chrome.zip`

> [!NOTE]
>
> - GitHub login is required to download artifacts
> - These builds are unsigned and require developer mode/settings

### Settings

Open the extension settings with the gear icon (⚙) in the popup. In browsers that do not support the standard options page API (for example Arc and Dia), and on Firefox for Android, which has no options page UI, the settings page opens in a new tab instead.

### Firefox Enterprise Policy

> [!NOTE]
> Due to Mozilla Add-on Policy, this is not possible with the Mozilla-hosted versions of the extension. You will need to fork the extension and change a hardcoded value to make this work.

Due to the above issue, a privacy notice must be displayed to comply with the Mozilla Add-on Policy. This can be pre-accepted by setting the following Firefox Enterprise Policy ([More about Firefox Policies][mozilla-policy]):

```json
{
    "policies": {
        "3rdparty": {
            "Extensions": {
                "{ef87d84c-2127-493f-b952-5b4e744245bc}": {
                    "consentOfflineDataCollection": true
                }
            }
        }
    }
}
```

## Capture exclusions

In the extension settings, optionally list hostnames (one per line) or
URL prefixes (not patterns). For example, `private.example` excludes
that hostname but not its subdomains; `*.private.example` includes them;
`chrome://newtab/` excludes Chrome's new-tab page. A URL prefix must include its
scheme (`http`, `https`, `file`, `about`, `chrome`, `edge` or an extension
scheme). A port (`private.example:443`)
or a pasted `https://private.example` is accepted and normalized. Lines that do
not reduce to a bare host are refused on save with a message rather than stored
as rules that never match. Single-label intranet hosts such as `nas` and
`my_host` are also accepted. URL prefixes match both the text entered and its
browser-normalized URL form (scheme/host case, punycode, and percent-encoding).
Path case is significant: `https://example.com/Private/` does not match
`https://example.com/private/`. Blank lists preserve normal tracking. These rules
apply before this extension logs or sends a matching tab's URL and title. The
same rules apply to the optional referrer: a page on an excluded host or prefix
is never recorded as the referrer of the next page, even with "strip URL path"
on.

Existing history is not deleted, desktop window watchers may still record the
browser window title, and a previously recorded permitted event can retain its
normal heartbeat tail (up to 80 seconds). Returning from an excluded tab starts
a fresh heartbeat rather than extending the previous event across that gap.

## URL in Window Title

Window watchers such as [aw-watcher-window](https://github.com/ActivityWatch/aw-watcher-window) only see the browser's window title, which on most platforms doesn't include the URL. Enabling **Show URL in window title** in the extension settings adds the active page's URL to the window title, so they can categorize browser activity by site. It is off by default.

- **Firefox** prepends `<url> - ` to the window title. The page and tab titles are not changed.
- **Chromium browsers** have no API for the window title, so the extension appends ` - <url>` to the page title, which Chromium uses as the window title. This is also visible in the tab strip and history. It follows in-page navigation (`pushState`, `#fragment` changes). It can't change built-in pages (`chrome://`, the New Tab page, the Chrome Web Store, the PDF viewer), and has no effect on windows renamed with Chrome's "Name window". The URL is removed again before the title is recorded in the web watcher bucket.

"Strip URL path" is a separate setting and does not apply here: with **Show URL in window title** on, the full address goes into the window title unless **Domain only** is on too. By default the full URL is shown, e.g. `https://example.com/docs?page=2`. Window titles can be read by other apps and appear when sharing your screen, so turn on **Domain only** to show just the domain instead, e.g. `example.com/`. The domain is followed by `/`, so a rule matching `example.com/` won't match `example.com-other.net`. For loopback hosts (`localhost`, `*.localhost`, `127.x.x.x`, `[::1]`) the port is included too, e.g. `localhost:3000/`, since local servers often differ only by port.

The address of a page covered by your capture exclusions is never added to the title.

## Building from Source

### Prerequisites

- Node.js 24.x (also used by CI for typechecking and tests; Vitest does not support Node.js 23 or 25)
- Git
- Make

### Build Steps

1. Clone the repository with submodules:

```sh
git clone --recurse-submodules https://github.com/ActivityWatch/aw-watcher-web.git
cd aw-watcher-web
```

2. Install dependencies:

```sh
make install
```

3. Build the extension:

```sh
# For Firefox:
make build-firefox

# For Chrome:
make build-chrome
```

This will create zip files in the `artifacts` directory:

- `artifacts/firefox.zip` for Firefox
- `artifacts/chrome.zip` for Chrome

## if you want to build safari version

1. First follow the steps above to build the extension:

```sh
make install
make build-safari
```

2. Convert the extension to Safari format:

```sh
xcrun safari-web-extension-converter ./build
```

after finished, xcode will open automatically.

3. In Xcode:

- Select build target of macOS
- Build the project (⌘B)
- Run the extension (⌘R)

4. Enable the extension in Safari:
    - Open Safari
    - Go to Safari > Settings > Extensions
    - Enable "aw-watcher-web"

> [!NOTE]
>
> - You need Xcode installed to build Safari extensions
> - The extension needs to be signed with your Apple Developer account
> - Safari extensions require macOS 11.0 or later

### Installing the Development Build

#### Chrome

1. Extract `artifacts/chrome.zip` to a folder
2. Go to `chrome://extensions`
3. Enable "Developer mode"
4. Click "Load unpacked" and select the extracted folder

#### Firefox

1. Go to `about:addons`
2. Click the gear icon (⚙️) and select "Install Add-on From File..."
3. Navigate to and select the `artifacts/firefox.zip` file

> [!NOTE]
> For Firefox, installing unsigned extensions requires Firefox Developer Edition or Nightly.
> In Firefox Developer Edition, you need to set `xpinstall.signatures.required` to `false` in `about:config`.

[activitywatch]: https://github.com/ActivityWatch/activitywatch
[firefox]: https://addons.mozilla.org/en-US/firefox/addon/aw-watcher-web/
[chrome]: https://chromewebstore.google.com/detail/activitywatch-web-watcher/nglaklhklhcoonedhgnpgddginnjdadi
[mozilla-policy]: https://mozilla.github.io/policy-templates/
[gh-actions]: https://github.com/ActivityWatch/aw-watcher-web/actions/workflows/build.yml?query=branch%3Amaster+is%3Asuccess
[docs-watchers]: https://docs.activitywatch.net/en/latest/watchers.html
[docs-architecture]: https://docs.activitywatch.net/en/latest/architecture.html
[docs-buckets-and-events]: https://docs.activitywatch.net/en/latest/buckets-and-events.html
