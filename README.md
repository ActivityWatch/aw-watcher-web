# aw-watcher-web

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/nglaklhklhcoonedhgnpgddginnjdadi.svg)][chrome]
[![Mozilla Add-on](https://img.shields.io/amo/v/aw-watcher-web.svg)][firefox]

A cross-browser WebExtension that serves as a web browser watcher for [ActivityWatch][activitywatch].

It enables detailed browser tracking by recording the active tab's title, URL,
audible state, and incognito state. Without it, ActivityWatch can usually only
see the browser window title from desktop window watchers.

Grouped tabs can include optional `tab_group` (the group name, including an empty
name) and `tab_group_color` fields. This needs the `tabGroups` permission, which
the extension does not currently request, so no browser records them today: Chrome
turns an installed extension off when an update adds that permission, until the
user accepts it. Ungrouped tabs and browsers without that API omit both fields. Group names and colors are sampled with each heartbeat, so renaming a
group appears by the next normal heartbeat; moving a tab between groups also
triggers an update. As with tab titles and URLs, group names may contain sensitive
information and are recorded in your local ActivityWatch data. These fields capture
context only: they do not automatically create categories or task reports.

**Learn more:** [Watchers][docs-watchers] • [Architecture][docs-architecture] •
[Buckets and events][docs-buckets-and-events]

## Time on the current site

Enable **Show time on the current site today in the popup** in the extension's
settings to see recorded time for the active tab's exact hostname since local
midnight. The option is off by default. It makes one server query when the popup
opens, not a background polling loop.

The total uses this browser's bucket across profiles, includes all ports on the
hostname, and keeps subdomains separate. It does not subtract AFK time or include
other browsers. Internal pages and non-HTTP(S) URLs do not show a total. If the
server or bucket is unavailable, the popup shows an unavailable message rather
than a misleading zero.

**Firefox query access:** recent aw-server releases intentionally restrict the
built-in `moz-extension://*` allowance to watcher writes and server info. The
popup cannot query through that allowance. With the Python aw-server, find this
extension's **Internal UUID** in `about:debugging#/runtime/this-firefox`, then add
only its exact `moz-extension://<UUID>` origin to `[server] cors_origins` in
`aw-server.toml` and restart the server. This explicitly trusts that extension
with the server API, not just this query. Do not broadly allow all extension
origins. Other server implementations may use different origin configuration.
The extension does not change server permissions automatically.

Developer checks: `make test-fast` and `make typecheck`.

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

## Building from Source

### Prerequisites

- Node.js (23 or higher)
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
