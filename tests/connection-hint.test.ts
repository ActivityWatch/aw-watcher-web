import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { connectionHint } from '../src/popup/connectionHint.ts'

const URL = 'http://127.0.0.1:5600'

describe('connectionHint', () => {
  it('says nothing while connected', () => {
    assert.equal(connectionHint(URL, true, 403), undefined)
  })

  it('names the address before the first send has finished', () => {
    assert.match(
      connectionHint(URL, undefined, undefined)!,
      /No answer yet from ActivityWatch at http:\/\/127\.0\.0\.1:5600/,
    )
  })

  it('names the address when the server cannot be reached', () => {
    for (const status of [0, undefined]) {
      const hint = connectionHint(URL, false, status)!
      assert.match(
        hint,
        /Can't reach ActivityWatch at http:\/\/127\.0\.0\.1:5600/,
      )
      assert.match(hint, /running/)
    }
  })

  it('says it is waiting for consent, not that the server is unreachable', () => {
    for (const success of [undefined, false]) {
      const hint = connectionHint(URL, success, 0, true)!
      assert.match(hint, /waiting for your consent/)
      assert.doesNotMatch(hint, /Can't reach|No answer/)
    }
    assert.equal(connectionHint(URL, true, undefined, true), undefined)
  })

  it('names no address before the base URL is stored', () => {
    assert.equal(
      connectionHint(undefined, false, 0),
      "Can't reach ActivityWatch. Is ActivityWatch running on this computer?",
    )
  })

  it('explains a CORS rejection instead of calling the server down', () => {
    const hint = connectionHint(URL, false, 403)!
    assert.match(hint, /refused this extension \(HTTP 403\)/)
    assert.match(hint, /cors_regex/)
    assert.doesNotMatch(hint, /Can't reach/)
  })

  it('points to the API key setting on 401', () => {
    assert.match(connectionHint(URL, false, 401)!, /API key \(HTTP 401\)/)
  })

  it('reports any other status as it is', () => {
    assert.equal(
      connectionHint(URL, false, 500),
      'ActivityWatch at http://127.0.0.1:5600 answered HTTP 500.',
    )
  })
})
