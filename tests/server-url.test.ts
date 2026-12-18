import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  discoverServerBaseUrl,
  FALLBACK_PORTS,
  parseServerPort,
  resolveServerBaseUrl,
  serverBaseUrl,
  type FetchLike,
} from '../src/background/serverUrl.ts'

describe('parseServerPort', () => {
  it('accepts valid ports as numbers or digit strings', () => {
    assert.equal(parseServerPort(5700), 5700)
    assert.equal(parseServerPort(' 5700 '), 5700)
    assert.equal(parseServerPort('1'), 1)
    assert.equal(parseServerPort('65535'), 65535)
  })

  it('rejects blank, out-of-range and non-numeric input', () => {
    for (const value of [
      undefined,
      null,
      '',
      '0',
      '65536',
      '-1',
      '56.5',
      '5600abc',
      'localhost:5700',
      NaN,
    ]) {
      assert.equal(parseServerPort(value), undefined, String(value))
    }
  })
})

describe('serverBaseUrl', () => {
  it('keeps the existing defaults when no port is stored', () => {
    assert.equal(serverBaseUrl(undefined, false), 'http://127.0.0.1:5600')
    assert.equal(serverBaseUrl(undefined, true), 'http://127.0.0.1:5666')
  })

  it('uses a stored port, always on loopback', () => {
    assert.equal(serverBaseUrl(5700, false), 'http://127.0.0.1:5700')
    assert.equal(serverBaseUrl(5700, true), 'http://127.0.0.1:5700')
  })

  it('falls back to the default for an invalid stored value', () => {
    assert.equal(
      serverBaseUrl('evil.example:80', false),
      'http://127.0.0.1:5600',
    )
    assert.equal(serverBaseUrl(70000, false), 'http://127.0.0.1:5600')
  })
})

describe('resolveServerBaseUrl', () => {
  const info = { hostname: 'h', version: 'v0.14.0', testing: false }
  /** A fake network where only these loopback ports answer, with this body. */
  const network =
    (answers: Record<number, unknown>): FetchLike =>
    async (url, _init) => {
      const port = Number(new URL(url).port)
      if (!(port in answers)) throw new Error('ECONNREFUSED')
      return { ok: true, json: async () => answers[port] }
    }

  it('keeps the default port when it answers, without probing others', async () => {
    const seen: number[] = []
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push(Number(new URL(url).port))
      return network({ 5600: info })(url, init)
    }
    assert.equal(
      await resolveServerBaseUrl(undefined, false, fetchImpl),
      'http://127.0.0.1:5600',
    )
    assert.deepEqual(seen, [5600])
  })

  it('finds aw-tauri on its fallback port when the default does not answer', async () => {
    const url = await resolveServerBaseUrl(
      undefined,
      false,
      network({ 15600: info }),
    )
    assert.equal(url, 'http://127.0.0.1:15600')
  })

  it('prefers the earliest fallback port when several answer', async () => {
    const url = await resolveServerBaseUrl(
      undefined,
      false,
      network({ 45600: info, 25600: info }),
    )
    assert.equal(url, 'http://127.0.0.1:25600')
  })

  it('ignores a listener that is not ActivityWatch', async () => {
    const url = await resolveServerBaseUrl(
      undefined,
      false,
      network({ [FALLBACK_PORTS[0]]: { hello: 'world' } }),
    )
    assert.equal(url, 'http://127.0.0.1:5600')
  })

  it('never overrides an explicit port or the development port', async () => {
    const answering = network({ 5611: info })
    assert.equal(
      await resolveServerBaseUrl('5700', false, answering),
      'http://127.0.0.1:5700',
    )
    assert.equal(
      await resolveServerBaseUrl(undefined, true, answering),
      'http://127.0.0.1:5666',
    )
  })

  it('falls back to the default when nothing answers', async () => {
    assert.equal(
      await resolveServerBaseUrl(undefined, false, network({})),
      'http://127.0.0.1:5600',
    )
  })

  it('does not hang on a stalled default or fallback request', async () => {
    // A request that never answers until its signal aborts, like a firewalled port.
    const stall: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new Error('aborted')),
        )
      })
    const answering = network({ 15600: info })
    const mixed: FetchLike = (url, init) =>
      [5600, 5611].includes(Number(new URL(url).port))
        ? stall(url, init)
        : answering(url, init)
    const started = Date.now()
    assert.equal(
      await resolveServerBaseUrl(undefined, false, mixed, 30),
      'http://127.0.0.1:15600',
    )
    assert.equal(
      await resolveServerBaseUrl(undefined, false, stall, 30),
      'http://127.0.0.1:5600',
    )
    assert.ok(Date.now() - started < 1000)
  })

  it('ignores a testing server on a fallback port', async () => {
    const testingInfo = { hostname: 'h', version: 'v0.14.0', testing: true }
    assert.deepEqual(
      await discoverServerBaseUrl(
        undefined,
        false,
        network({ 5611: testingInfo }),
      ),
      { url: 'http://127.0.0.1:5600', source: 'unresolved' },
    )
  })

  it('reports discovery source for configured, default, discovered, and unresolved', async () => {
    assert.deepEqual(
      await discoverServerBaseUrl('5700', false, network({ 5611: info })),
      { url: 'http://127.0.0.1:5700', source: 'configured' },
    )
    assert.deepEqual(
      await discoverServerBaseUrl(undefined, false, network({ 5600: info })),
      { url: 'http://127.0.0.1:5600', source: 'default' },
    )
    assert.deepEqual(
      await discoverServerBaseUrl(undefined, false, network({ 15600: info })),
      { url: 'http://127.0.0.1:15600', source: 'discovered' },
    )
    assert.deepEqual(
      await discoverServerBaseUrl(undefined, false, network({})),
      { url: 'http://127.0.0.1:5600', source: 'unresolved' },
    )
  })
})
