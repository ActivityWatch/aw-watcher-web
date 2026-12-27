import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  active: vi.fn(),
  get: vi.fn(),
  listener: vi.fn(),
  browser: vi.fn(),
  hostname: vi.fn(),
  profile: vi.fn(),
  strip: vi.fn(),
  exclusions: vi.fn(),
  originalTitle: vi.fn(),
}))
vi.mock('webextension-polyfill', () => ({
  default: {
    tabs: { query: mocks.query },
    storage: {
      local: { get: mocks.get, onChanged: { addListener: mocks.listener } },
    },
  },
}))
vi.mock('../src/background/helpers', async (importActual) => ({
  getActiveWindowTab: mocks.active,
  getBrowser: mocks.browser,
  // Real implementation: the strip test must use the production URL rule.
  sanitizeUrl: (
    await importActual<typeof import('../src/background/helpers')>()
  ).sanitizeUrl,
}))
vi.mock('../src/storage', () => ({
  getHostname: mocks.hostname,
  getProfileName: mocks.profile,
  getStripUrlPath: mocks.strip,
  getCaptureExclusions: mocks.exclusions,
}))
vi.mock('../src/background/urlInTitle', () => ({
  originalTitle: mocks.originalTitle,
}))
vi.mock('../src/background/url', () => ({ decodeURL: (url: string) => url }))

import { createMediaCapture } from '../src/background/media'

const tab = (id: number, extra = {}) => ({
  id,
  url: `https://example.org/${id}`,
  title: `Tab ${id}`,
  audible: true,
  ...extra,
})
let settings: { enabled: boolean; trackBackgroundMedia?: boolean }
let client: {
  heartbeat: ReturnType<typeof vi.fn>
  ensureBucket: ReturnType<typeof vi.fn>
}

beforeEach(() => {
  vi.resetAllMocks()
  settings = { enabled: true, trackBackgroundMedia: true }
  mocks.get.mockImplementation(async () => ({ ...settings }))
  mocks.active.mockResolvedValue(tab(1))
  mocks.query.mockResolvedValue([
    tab(42, { active: true, windowId: 2 }),
    tab(18),
    tab(1),
  ])
  mocks.browser.mockResolvedValue('firefox')
  mocks.hostname.mockResolvedValue('host')
  mocks.strip.mockResolvedValue(false)
  mocks.exclusions.mockResolvedValue({ hostnames: [], urlPrefixes: [] })
  mocks.originalTitle.mockImplementation(async (_id, _url, title) => title)
  client = {
    heartbeat: vi.fn().mockResolvedValue(undefined),
    ensureBucket: vi.fn().mockResolvedValue(undefined),
  }
})

describe('audible set capture', () => {
  it('queries all audible tabs and sends one sorted snapshot, including selected tabs in other windows', async () => {
    const media = createMediaCapture(client as any)
    await media.sample(new Date('2026-10-03T09:00:00Z'))
    expect(mocks.query).toHaveBeenCalledWith({ audible: true })
    expect(client.heartbeat).toHaveBeenCalledTimes(1)
    expect(client.heartbeat.mock.calls[0]).toEqual([
      'aw-watcher-web-media-firefox_host',
      80,
      {
        timestamp: new Date('2026-10-03T09:00:00Z'),
        duration: 0,
        data: {
          tabs: [
            { tabId: 18, url: 'https://example.org/18', title: 'Tab 18' },
            { tabId: 42, url: 'https://example.org/42', title: 'Tab 42' },
          ],
        },
      },
    ])
  })

  it('stores only scheme://host:port/ when Strip URL path is on, like foreground heartbeats', async () => {
    mocks.strip.mockResolvedValue(true)
    mocks.query.mockResolvedValue([
      tab(18, { url: 'https://example.com/watch?v=secret&token=abc#t=1' }),
      tab(19, { url: 'http://localhost:5600/private/page' }),
    ])
    const media = createMediaCapture(client as any)
    await media.sample(new Date('2026-10-03T09:00:00Z'))
    expect(client.heartbeat.mock.calls[0][2].data.tabs).toEqual([
      { tabId: 18, url: 'https://example.com/', title: 'Tab 18' },
      { tabId: 19, url: 'http://localhost:5600/', title: 'Tab 19' },
    ])
  })

  it('leaves out tabs a capture exclusion rule covers, like foreground heartbeats', async () => {
    mocks.exclusions.mockResolvedValue({
      hostnames: ['*.private.example'],
      urlPrefixes: ['https://example.com/secret/'],
    })
    mocks.query.mockResolvedValue([
      tab(18, { url: 'https://example.com/secret/video' }),
      tab(19, { url: 'https://app.private.example/watch' }),
      tab(20, { url: 'https://example.com/public' }),
    ])
    const media = createMediaCapture(client as any)
    await media.sample(new Date('2026-10-03T09:00:00Z'))
    expect(client.heartbeat.mock.calls[0][2].data.tabs).toEqual([
      { tabId: 20, url: 'https://example.com/public', title: 'Tab 20' },
    ])
  })

  it("records the page's own title, not the URL the extension added to the window title", async () => {
    mocks.strip.mockResolvedValue(true)
    mocks.query.mockResolvedValue([
      tab(18, {
        url: 'https://example.com/watch?token=secret',
        title: 'Video - https://example.com/watch?token=secret',
      }),
      tab(19, { url: 'https://example.com/gone' }),
    ])
    mocks.originalTitle.mockImplementation(async (id, _url, title) =>
      id === 18 ? 'Video' : id === 19 ? undefined : title,
    )
    const media = createMediaCapture(client as any)
    await media.sample(new Date('2026-10-03T09:00:00Z'))
    expect(mocks.originalTitle).toHaveBeenCalledWith(
      18,
      'https://example.com/watch?token=secret',
      'Video - https://example.com/watch?token=secret',
    )
    expect(client.heartbeat.mock.calls[0][2].data.tabs).toEqual([
      { tabId: 18, url: 'https://example.com/', title: 'Video' },
    ])
  })

  it('tags snapshots with a named profile, like foreground heartbeats', async () => {
    mocks.profile.mockResolvedValue('work')
    const media = createMediaCapture(client as any)
    await media.sample(new Date('2026-10-03T09:00:00Z'))
    expect(client.heartbeat.mock.calls[0][2].data).toEqual({
      tabs: [
        { tabId: 18, url: 'https://example.org/18', title: 'Tab 18' },
        { tabId: 42, url: 'https://example.org/42', title: 'Tab 42' },
      ],
      profile: 'work',
    })
  })

  it('is default-off and does not query tabs while disabled', async () => {
    settings = { enabled: true }
    const media = createMediaCapture(client as any)
    await media.sample()
    settings = { enabled: false, trackBackgroundMedia: true }
    await media.sample()
    expect(mocks.query).not.toHaveBeenCalled()
    expect(client.heartbeat).not.toHaveBeenCalled()
  })

  it('filters private/muted/missing metadata, works without a foreground tab, and observes removal', async () => {
    mocks.active.mockResolvedValue(undefined)
    mocks.query.mockResolvedValue([
      tab(3, { incognito: true }),
      tab(7, { mutedInfo: { muted: true } }),
      tab(9, { mutedInfo: { muted: false } }),
      tab(4, { title: '' }),
      tab(5, { url: undefined }),
      tab(6, { id: undefined }),
      tab(8),
    ])
    const media = createMediaCapture(client as any)
    await media.sample()
    expect(
      client.heartbeat.mock.calls[0][2].data.tabs.map((t: any) => t.tabId),
    ).toEqual([8, 9])
    mocks.query.mockResolvedValue([])
    await media.sample()
    expect(client.heartbeat.mock.calls[1][2].data).toEqual({ tabs: [] })
  })

  it('normalizes query order and does not synthesize a previous-state heartbeat', async () => {
    const media = createMediaCapture(client as any)
    await media.sample()
    mocks.query.mockResolvedValue([tab(18), tab(42)])
    await media.sample()
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
    expect(client.heartbeat.mock.calls[0][2].data).toEqual(
      client.heartbeat.mock.calls[1][2].data,
    )
  })

  it('recreates only the typed media bucket and stops after a bounded retry', async () => {
    const media = createMediaCapture(client as any)
    client.heartbeat.mockRejectedValue(new Error('offline'))
    await media.sample()
    expect(client.ensureBucket).toHaveBeenCalledWith(
      'aw-watcher-web-media-firefox_host',
      'web.tab.audible',
      'host',
    )
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
    settings.trackBackgroundMedia = false
    await media.settingsChanged()
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
  })

  it('clears the successfully recorded set on opt-out and extension disable once', async () => {
    const media = createMediaCapture(client as any)
    await media.sample()
    settings.trackBackgroundMedia = false
    await media.settingsChanged()
    await media.settingsChanged()
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
    expect(client.heartbeat.mock.calls[1][2].data).toEqual({ tabs: [] })
    settings.trackBackgroundMedia = true
    await media.sample()
    settings.enabled = false
    await media.settingsChanged()
    expect(client.heartbeat.mock.calls[3][2].data).toEqual({ tabs: [] })
  })

  it('invalidates an in-flight query on opt-out', async () => {
    const media = createMediaCapture(client as any)
    let resolve!: (value: any) => void
    mocks.query.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    const sample = media.sample()
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalled())
    settings.trackBackgroundMedia = false
    const control = media.settingsChanged()
    resolve([tab(18)])
    await Promise.all([sample, control])
    expect(client.heartbeat).not.toHaveBeenCalled()
  })

  // The settings read is awaited at each transmission guard. An opt-out that
  // lands while that read is in flight must win even if the read returns the
  // stale enabled value (call 2: pre-bucket guard in sample; call 3: guard in send).
  it.each([2, 3])(
    'does not send when opt-out lands during settings read #%i',
    async (heldCall) => {
      const media = createMediaCapture(client as any)
      let release!: () => void
      let held = false
      let calls = 0
      mocks.get.mockImplementation(async () => {
        const snapshot = { ...settings }
        if (++calls === heldCall) {
          held = true
          await new Promise<void>((r) => {
            release = r
          })
        }
        return snapshot
      })
      const sample = media.sample()
      await vi.waitFor(() => expect(held).toBe(true))
      settings.trackBackgroundMedia = false
      const control = media.settingsChanged()
      release()
      await Promise.all([sample, control])
      expect(
        client.heartbeat.mock.calls.filter(([, , e]) => e.data.tabs.length),
      ).toEqual([])
    },
  )

  it('clears after a send already in flight, before control acknowledgement', async () => {
    const media = createMediaCapture(client as any)
    let resolve!: () => void
    client.heartbeat.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolve = r
        }),
    )
    const sample = media.sample()
    await vi.waitFor(() => expect(client.heartbeat).toHaveBeenCalledTimes(1))
    settings.trackBackgroundMedia = false
    const control = media.settingsChanged()
    resolve()
    await Promise.all([sample, control])
    expect(client.heartbeat.mock.calls[1][2].data).toEqual({ tabs: [] })
  })

  it('does not retry metadata after opt-out during a failed send', async () => {
    const media = createMediaCapture(client as any)
    let reject!: (error: Error) => void
    client.heartbeat.mockImplementationOnce(
      () =>
        new Promise<void>((_, r) => {
          reject = r
        }),
    )
    const sample = media.sample()
    await vi.waitFor(() => expect(client.heartbeat).toHaveBeenCalledTimes(1))
    settings.trackBackgroundMedia = false
    const control = media.settingsChanged()
    reject(new Error('offline'))
    await Promise.all([sample, control])
    expect(client.heartbeat).toHaveBeenCalledTimes(1)
    expect(client.ensureBucket).not.toHaveBeenCalled()
  })

  it('reads settings and fresh tabs after restart instead of replaying a cached set', async () => {
    await createMediaCapture(client as any).sample()
    mocks.query.mockResolvedValue([tab(99)])
    await createMediaCapture(client as any).sample()
    expect(
      client.heartbeat.mock.calls[1][2].data.tabs.map((t: any) => t.tabId),
    ).toEqual([99])
    settings.trackBackgroundMedia = false
    await createMediaCapture(client as any).sample()
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
  })

  it('timestamps a delayed sample at observation time, not queue time', async () => {
    const media = createMediaCapture(client as any)
    let release!: () => void
    client.heartbeat.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          release = r
        }),
    )
    const first = media.sample()
    await vi.waitFor(() => expect(client.heartbeat).toHaveBeenCalledTimes(1))
    const queuedAt = Date.now()
    // Queued behind the blocked first sample for longer than the margin below.
    const second = media.sample()
    await new Promise((r) => setTimeout(r, 60))
    release()
    await Promise.all([first, second])
    const timestamp = client.heartbeat.mock.calls[1][2].timestamp as Date
    expect(timestamp.getTime()).toBeGreaterThanOrEqual(queuedAt + 50)
  })

  it('skips a sample when the foreground switches during the audible query', async () => {
    const media = createMediaCapture(client as any)
    mocks.active.mockResolvedValueOnce(tab(1)).mockResolvedValueOnce(tab(42))
    await media.sample()
    expect(client.heartbeat).not.toHaveBeenCalled()
  })

  it('closes the previous bucket when the hostname changes', async () => {
    const media = createMediaCapture(client as any)
    await media.sample()
    expect(client.heartbeat.mock.calls[0][0]).toBe(
      'aw-watcher-web-media-firefox_host',
    )
    mocks.hostname.mockResolvedValue('other')
    await media.sample()
    expect(client.heartbeat.mock.calls[1][0]).toBe(
      'aw-watcher-web-media-firefox_host',
    )
    expect(client.heartbeat.mock.calls[1][2].data).toEqual({ tabs: [] })
    expect(client.heartbeat.mock.calls[2][0]).toBe(
      'aw-watcher-web-media-firefox_other',
    )
  })

  it('does not send new-bucket metadata when opt-out lands while closing the old bucket', async () => {
    const media = createMediaCapture(client as any)
    await media.sample()
    mocks.hostname.mockResolvedValue('other')
    let releaseClose!: () => void
    client.heartbeat.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          releaseClose = r
        }),
    )
    const sample = media.sample()
    // The second heartbeat is the old bucket's closing snapshot, now blocked.
    await vi.waitFor(() => expect(client.heartbeat).toHaveBeenCalledTimes(2))
    settings.trackBackgroundMedia = false
    const control = media.settingsChanged()
    releaseClose()
    await Promise.all([sample, control])
    // Only the first sample and the old-bucket close ran: no metadata for the
    // new bucket was published after opt-out.
    expect(client.heartbeat).toHaveBeenCalledTimes(2)
    expect(client.heartbeat.mock.calls.map((c) => c[0])).not.toContain(
      'aw-watcher-web-media-firefox_other',
    )
  })
})
