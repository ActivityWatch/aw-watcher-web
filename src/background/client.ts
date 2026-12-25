import config from '../config'

import { AWClient, IEvent } from 'aw-client'
import retry from 'p-retry'
import { emitNotification, getBrowser, logHttpError } from './helpers'
import {
  discoverServerBaseUrl,
  requiresApiKey,
  serverBaseUrl,
  type FetchLike,
  type ServerDiscoveryResult,
} from './serverUrl'
import {
  getApiKey,
  getHostname,
  getServerPort,
  getSyncStatus,
  setSyncStatus,
} from '../storage'

export const getClient = () =>
  new AWClient('aw-client-web', { testing: config.isDevelopment })

const localFetch: FetchLike = (url, init) => fetch(url, init)

/** Apply stored settings (API key, server port) before the client is used. */
export const loadClientSettings = async (
  client: AWClient,
): Promise<ServerDiscoveryResult> => {
  const port = await getServerPort()
  let apiKey = await getApiKey()
  let result = await discoverServerBaseUrl(
    port,
    config.isDevelopment,
    localFetch,
  )
  if (apiKey && result.source === 'discovered') {
    const required = await requiresApiKey(result.url, localFetch)
    if (required === undefined) {
      // It went away between the two requests: look again later.
      result = { url: serverBaseUrl(undefined, false), source: 'unresolved' }
    } else if (!required) {
      apiKey = undefined
    }
  }
  client.baseURL = result.url
  client.apiURL = client.baseURL + '/api'
  client.token = apiKey
  return result
}

// TODO: We might want to get the hostname somehow, maybe like this:
// https://stackoverflow.com/questions/28223087/how-can-i-allow-firefox-or-chrome-to-read-a-pcs-hostname-or-other-assignable
export function ensureBucket(
  client: AWClient,
  bucketId: string,
  hostname: string,
) {
  return retry(
    () =>
      client
        .ensureBucket(bucketId, 'web.tab.current', hostname)
        .catch((err) => {
          console.error('Failed to create bucket, retrying...')
          logHttpError(err)
          return Promise.reject(err)
        }),
    { retries: 3, minTimeout: 500 },
  )
}

export async function detectHostname(client: AWClient) {
  console.debug('Attempting to detect hostname from server...')
  return retry(
    () => {
      console.debug('Making request to server for hostname...')
      return client.getInfo()
    },
    {
      retries: 3,
      onFailedAttempt: (error) => {
        console.warn(
          `Failed to detect hostname (attempt ${error.attemptNumber}/${
            error.retriesLeft + error.attemptNumber
          }):`,
          error.message,
        )
      },
    },
  )
    .then((info) => {
      console.info('Successfully detected hostname:', info.hostname)
      return info.hostname
    })
    .catch((err) => {
      console.error('All attempts to detect hostname failed:', err)
      return undefined
    })
}

export async function sendHeartbeat(
  client: AWClient,
  bucketId: string,
  timestamp: Date,
  data: IEvent['data'],
  pulsetime: number,
) {
  const hostname = (await getHostname()) ?? 'unknown'
  const syncStatus = await getSyncStatus()
  return retry(
    () =>
      client.heartbeat(bucketId, pulsetime, {
        data,
        duration: 0,
        timestamp,
      }),
    {
      retries: 3,
      onFailedAttempt: () =>
        ensureBucket(client, bucketId, hostname)
          .then(() => {})
          .catch(() => {}),
    },
  )
    .then(() => {
      if (syncStatus.success === false) {
        emitNotification(
          'Now connected again',
          'Connection to ActivityWatch server established again',
        )
      }
      setSyncStatus(true)
    })
    .catch((err) => {
      // `undefined` is a fresh install with nothing stored yet: announce that
      // too. Only an already-announced outage (`false`) stays silent.
      if (syncStatus.success !== false) {
        emitNotification(
          'Unable to send event to server',
          'Please ensure that ActivityWatch is running',
        )
      }
      setSyncStatus(false)
      return logHttpError(err)
    })
}

// The hostname lookup started on install. getBucketId waits for it, so
// heartbeats sent right after install don't go to a bucket without the
// hostname. A failed lookup still lets them through.
let hostnameLookup: Promise<unknown> = Promise.resolve()
export const trackHostnameLookup = <T>(lookup: Promise<T>): Promise<T> => {
  hostnameLookup = lookup.catch(() => undefined)
  return lookup
}

export const getBucketId = async (): Promise<string> => {
  await hostnameLookup
  const browser = await getBrowser()
  const hostname = await getHostname()
  if (hostname !== undefined) {
    return `aw-watcher-web-${browser}_${hostname}`
  } else {
    return `aw-watcher-web-${browser}`
  }
}
