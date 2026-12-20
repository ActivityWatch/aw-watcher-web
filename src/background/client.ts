import config from '../config'

import { AWClient, IEvent } from 'aw-client'
import retry from 'p-retry'
import { emitNotification, getBrowser, logHttpError } from './helpers'
import {
  getApiKey,
  getHostname,
  getSyncStatus,
  setSyncStatus,
} from '../storage'

export const getClient = () =>
  new AWClient('aw-client-web', { testing: config.isDevelopment })

export const loadApiKey = async (client: AWClient) => {
  client.token = await getApiKey()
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
      // Awaited: heartbeat() sends twice back to back, and the second send
      // must read this status, not the stale one (#313). A failed write must
      // not reach the .catch below, which reports server outages: the event
      // was delivered.
      return setSyncStatus(true).catch((err) =>
        console.error('Failed to store sync status:', err),
      )
    })
    .catch(async (err) => {
      // `undefined` is a fresh install with nothing stored yet: announce that
      // too. Only an already-announced outage (`false`) stays silent.
      if (syncStatus.success !== false) {
        emitNotification(
          'Unable to send event to server',
          'Please ensure that ActivityWatch is running',
        )
      }
      // A failed write must not skip logging the original error.
      await setSyncStatus(false).catch((e) =>
        console.error('Failed to store sync status:', e),
      )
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
