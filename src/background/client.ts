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

// Bucket ids go into request URLs unescaped, so replace every character that
// isn't safe there. Writing it as ~<hex>~ keeps different names different.
const escapeProfileName = (profile: string) =>
  profile.replace(
    /[^\p{L}\p{M}\p{N} ._-]/gu,
    (char) => `~${char.codePointAt(0)!.toString(16)}~`,
  )

// A named profile gets its own bucket. The server only extends a bucket's latest
// event, so profiles that share a bucket cut each other's events to 0 s (#291).
export const getBucketId = async (profile?: string): Promise<string> => {
  await hostnameLookup
  const browser = await getBrowser()
  const hostname = await getHostname()
  if (profile) {
    // "~" can't be in a hostname, so this never equals another device's bucket id.
    return `aw-watcher-web-${browser}_${hostname ?? ''}~${escapeProfileName(profile)}`
  }
  if (hostname !== undefined) {
    return `aw-watcher-web-${browser}_${hostname}`
  } else {
    return `aw-watcher-web-${browser}`
  }
}
