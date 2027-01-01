import browser from 'webextension-polyfill'

// Send a message to the background every 5 seconds to keep the Service Worker
// alive. Each one also makes it check the focus, as Brave reports no event for
// some changes, such as hiding the app.
function keepAlive() {
  browser.runtime.sendMessage({ type: 'KEEP_ALIVE' }).catch(() => {
    // Expected during reload
  })
}

setInterval(keepAlive, 5 * 1000)
keepAlive()
