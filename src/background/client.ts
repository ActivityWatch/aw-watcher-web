import config from '../config'

import { AWClient, FetchError, IEvent } from 'aw-client'
import retry from 'p-retry'
import { emitNotification, getBrowser, logHttpError } from './helpers'
import { serverBaseUrl, withoutDashboardToken } from './serverUrl'
import {
  addSharedBucketSighting,
  getApiKey,
  getHostname,
  getServerPort,
  getSyncStatus,
  setSyncErrorStatus,
  setSyncStatus,
} from '../storage'

// aw-client's heartbeat() drops the server's answer: the event as it is stored
// now. Skipping its queue is safe, heartbeat.ts sends one at a time.
class Client extends AWClient {
  heartbeat(bucketId: string, pulsetime: number, event: IEvent): Promise<any> {
    return this['send_heartbeat'](bucketId, pulsetime, event)
  }
}

export const getClient = () =>
  new Client('aw-client-web', { testing: config.isDevelopment })

export const loadApiKey = async (client: AWClient) => {
  client.token = await getApiKey()
}

/** Apply stored settings (API key, server port) before the client is used. */
export const loadClientSettings = async (client: AWClient) => {
  const port = await getServerPort()
  client.baseURL = serverBaseUrl(port, config.isDevelopment)
  client.apiURL = client.baseURL + '/api'
  await loadApiKey(client)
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

/**
 * The server only extends the latest event of a bucket. When a second browser
 * profile writes to the same bucket, every heartbeat starts a new event of
 * zero length and both profiles lose their time.
 *
 * So if a heartbeat that should have extended our last event became a new one,
 * somebody else has written in between. (Asking for the latest event would be
 * more direct, but the server doesn't let Firefox extensions read events.)
 */
async function checkSharedBucket(
  stored: IEvent,
  sentAt: Date,
  pulsetime: number,
  previous: Awaited<ReturnType<typeof getSyncStatus>>,
) {
  if (stored.timestamp.getTime() < sentAt.getTime() || !previous.heartbeat)
    return
  // Our last heartbeat never arrived, so there was nothing to extend.
  if (previous.success === false) return
  // After a pause or a restart, a new event is what should happen. And a page
  // that changes its address and then its title within a moment starts an event
  // that has no length yet, so there is nothing to extend either.
  // Like the server, compare the times of the heartbeats, not of the answers.
  const silence = sentAt.getTime() - new Date(previous.heartbeat).getTime()
  if (silence < 1000 || silence > pulsetime * 1000) return

  const { firstWarning } = await addSharedBucketSighting(sentAt)
  if (firstWarning) {
    emitNotification(
      'Browser time is not being recorded',
      'Two browsers or profiles are recording to the same place, so ActivityWatch counts neither. Click the ActivityWatch icon to see what to do.',
    )
  }
}

function httpStatus(err: unknown) {
  return (err as { response?: { status?: number } })?.response?.status
}

// Everything that holds an address, or a title that can be one.
function recordedData(data: IEvent['data'], baseURL: string): IEvent['data'] {
  const recorded = { ...data }
  for (const key of ['url', 'title', 'referrer']) {
    const value = recorded[key]
    if (typeof value === 'string')
      recorded[key] = withoutDashboardToken(value, baseURL)
  }
  return recorded
}

// The server answered and said no. Asking again gets the same answer, and
// until the failure is stored the popup still says Connected.
function isRefusal(err: unknown) {
  const status = httpStatus(err)
  return status === 401 || status === 403
}

export async function sendHeartbeat(
  client: AWClient,
  bucketId: string,
  timestamp: Date,
  data: IEvent['data'],
  pulsetime: number,
  extendsLastEvent = false,
) {
  const hostname = (await getHostname()) ?? 'unknown'
  const syncStatus = await getSyncStatus()
  let bucketCreated = false
  return retry(
    () =>
      client.heartbeat(bucketId, pulsetime, {
        data: recordedData(data, client.baseURL),
        duration: 0,
        timestamp,
      }),
    {
      retries: 3,
      shouldRetry: (err) => !isRefusal(err),
      onFailedAttempt: async (err) => {
        if (isRefusal(err)) return
        await ensureBucket(client, bucketId, hostname)
          .then(() => {
            if (httpStatus(err) === 404) bucketCreated = true
          })
          .catch(() => {})
      },
    },
  )
    .then(async (stored: IEvent | void) => {
      if (extendsLastEvent && !bucketCreated && stored) {
        // The event was delivered: a failure here is not a server outage.
        await checkSharedBucket(stored, timestamp, pulsetime, syncStatus).catch(
          (err) => console.error('Failed to check the bucket:', err),
        )
      }
      if (syncStatus.success === false) {
        emitNotification(
          'Now connected again',
          'Connection to ActivityWatch server established again',
        )
      }
      setSyncStatus(true, timestamp)
    })
    .catch((err) => {
      // `undefined` is a fresh install with nothing stored yet: announce that
      // too. Only an already-announced outage (`false`) stays silent.
      if (syncStatus.success !== false) {
        emitNotification(
          'Unable to send event to server',
          isRefusal(err)
            ? 'ActivityWatch refused this extension. Click the ActivityWatch icon to see what to do.'
            : 'Please ensure that ActivityWatch is running',
        )
      }
      // Before the success flag: the popup reads the status when the flag changes.
      setSyncErrorStatus(err instanceof FetchError ? err.response.status : 0)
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
    // "~" can't be in a hostname (the settings page refuses it too), so this
    // never equals another device's bucket id.
    return `aw-watcher-web-${browser}_${hostname ?? ''}~${escapeProfileName(profile)}`
  }
  if (hostname !== undefined) {
    return `aw-watcher-web-${browser}_${hostname}`
  } else {
    return `aw-watcher-web-${browser}`
  }
}
