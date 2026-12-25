// The extension only ever talks to a loopback server. Only the port is
// configurable (for example, one ActivityWatch instance per OS user on a
// shared machine); the host is intentionally fixed to 127.0.0.1.
export const DEFAULT_PORT = 5600
export const TESTING_PORT = 5666

/** Returns a valid TCP port (1-65535), or undefined for blank/invalid input. */
export function parseServerPort(value: unknown): number | undefined {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d+$/.test(text.trim())) return undefined
  const port = Number(text.trim())
  return port >= 1 && port <= 65535 ? port : undefined
}

export function serverBaseUrl(port: unknown, testing: boolean): string {
  const configured = parseServerPort(port)
  const effective = configured ?? (testing ? TESTING_PORT : DEFAULT_PORT)
  return `http://127.0.0.1:${effective}`
}

/**
 * Ports aw-tauri falls back to when the OS refuses the configured one (for example a
 * Windows Hyper-V/WSL reserved range covering 5600). Must stay in sync with
 * `FALLBACK_PORTS` in aw-tauri's `port_fallback.rs`.
 */
export const FALLBACK_PORTS = [5611, 15600, 25600, 35600, 45600]

export type FetchLike = (
  url: string,
  init: RequestInit & { signal: AbortSignal },
) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>

/** True if a loopback ActivityWatch server answers `/api/0/info` on this port. */
export async function isActivityWatch(
  port: number,
  fetchImpl: FetchLike,
  timeoutMs = 750,
): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/0/info`, {
      signal: controller.signal,
    })
    if (!response.ok) return false
    const info = (await response.json()) as Record<string, unknown> | null
    return (
      typeof info?.hostname === 'string' &&
      typeof info?.version === 'string' &&
      info?.testing === false
    )
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * True if this server answers 401 without an API key, false if it does not ask for one,
 * undefined if it did not answer. A server on a fallback port only gets the stored key
 * after it asked: another OS user's server without authentication must not receive it.
 *
 * `/api/0/info` is public even when a key is set, so ask with a heartbeat. The empty body
 * is rejected before anything is stored, and it is an endpoint aw-server-rust lets
 * Firefox extensions use.
 */
export async function requiresApiKey(
  baseUrl: string,
  fetchImpl: FetchLike,
  timeoutMs = 750,
): Promise<boolean | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(
      `${baseUrl}/api/0/buckets/aw-watcher-web-auth-check/heartbeat?pulsetime=0`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      },
    )
    return response.status === 401
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export type ServerUrlSource =
  | 'configured'
  | 'default'
  | 'discovered'
  | 'unresolved'

export interface ServerDiscoveryResult {
  url: string
  source: ServerUrlSource
}

/**
 * Like `serverBaseUrl`, but when no port is configured and the default port does not
 * answer, look for an ActivityWatch server on aw-tauri's fixed fallback ports. An explicit
 * port and the development port are never second-guessed.
 *
 * Returns both the URL and how it was chosen so callers can:
 * - retry discovery later when `source === 'unresolved'` (browser started before aw-tauri)
 * - check that a `'discovered'` server asks for an API key before sending the stored one
 */
export async function discoverServerBaseUrl(
  port: unknown,
  testing: boolean,
  fetchImpl: FetchLike,
  timeoutMs = 750,
): Promise<ServerDiscoveryResult> {
  if (testing || parseServerPort(port) !== undefined) {
    return { url: serverBaseUrl(port, testing), source: 'configured' }
  }
  if (await isActivityWatch(DEFAULT_PORT, fetchImpl, timeoutMs)) {
    return { url: serverBaseUrl(undefined, false), source: 'default' }
  }
  const found = await Promise.all(
    FALLBACK_PORTS.map((candidate) =>
      isActivityWatch(candidate, fetchImpl, timeoutMs),
    ),
  )
  const index = found.indexOf(true)
  return index === -1
    ? { url: serverBaseUrl(undefined, false), source: 'unresolved' }
    : { url: serverBaseUrl(FALLBACK_PORTS[index], false), source: 'discovered' }
}

export async function resolveServerBaseUrl(
  port: unknown,
  testing: boolean,
  fetchImpl: FetchLike,
  timeoutMs = 750,
): Promise<string> {
  const { url } = await discoverServerBaseUrl(
    port,
    testing,
    fetchImpl,
    timeoutMs,
  )
  return url
}
