import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  parseServerPort,
  serverBaseUrl,
  withoutDashboardToken,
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

describe('withoutDashboardToken', () => {
  const BASE = 'http://127.0.0.1:5600'

  it('drops the token in every form a browser shows', () => {
    const cases = {
      'localhost:5600/?token=KEY': 'localhost:5600/',
      '127.0.0.1:5600/?token=KEY': '127.0.0.1:5600/',
      '[::1]:5600/?token=KEY': '[::1]:5600/',
      'LOCALHOST:5600/?token=KEY': 'LOCALHOST:5600/',
      '127.0.0.1:5600?token=KEY': '127.0.0.1:5600',
      '127.0.0.1:5600/?token=KEY#/activity/pc/':
        '127.0.0.1:5600/#/activity/pc/',
      '127.0.0.1:5600/?a=1&token=KEY': '127.0.0.1:5600/?a=1',
      '127.0.0.1:5600/?token=KEY&a=1': '127.0.0.1:5600/?a=1',
      '127.0.0.1:5600/?a=1&token=KEY&b=2#/x': '127.0.0.1:5600/?a=1&b=2#/x',
      '127.0.0.1:5600/?token=K%2B+%2F%3F%3D%26#/x': '127.0.0.1:5600/#/x',
      '127.0.0.1:5600/?token=a=b': '127.0.0.1:5600/',
      '127.0.0.1:5600/?token=K…': '127.0.0.1:5600/',
      '127.0.0.1:5600/?token': '127.0.0.1:5600/',
    }
    for (const [shown, recorded] of Object.entries(cases)) {
      for (const prefix of [
        '',
        'http://',
        'view-source:',
        'view-source:http://',
      ]) {
        assert.equal(
          withoutDashboardToken(prefix + shown, BASE),
          prefix + recorded,
        )
      }
    }
  })

  it('leaves other addresses, parameters and titles alone', () => {
    for (const text of [
      '',
      'ActivityWatch',
      'https://example.com/?token=KEY',
      'http://localhost:8080/?token=KEY',
      'http://127.0.0.1:56001/?token=KEY',
      'http://localhost:5600.example.com/?token=KEY',
      'https://example.com/localhost:5600/?token=KEY',
      'http://127.0.0.1:5600/?mytoken=1&token2=2&',
      'http://127.0.0.1:5600/?',
      'http://127.0.0.1:5600/#/x?token=KEY',
    ]) {
      assert.equal(withoutDashboardToken(text, BASE), text)
    }
  })

  it('goes by the configured port', () => {
    const at = (port: string) => `http://localhost${port}/?token=KEY`
    const clean = (port: string, base: string) =>
      withoutDashboardToken(at(port), base) === `http://localhost${port}/`
    assert.ok(clean(':5700', 'http://127.0.0.1:5700'))
    assert.ok(!clean(':5600', 'http://127.0.0.1:5700'))
    // Browsers leave the default port out.
    assert.ok(clean('', 'http://127.0.0.1:80'))
    assert.ok(!clean('', BASE))
  })
})
