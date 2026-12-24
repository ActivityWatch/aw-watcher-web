import { AWClient } from 'aw-client'
import config from '../config'
import { addSharedBucketSighting, getSyncStatus } from '../storage'
import { emitNotification } from './helpers'

/**
 * The server only extends the latest event of a bucket. When a second browser
 * profile writes to the same bucket, every heartbeat starts a new event of
 * zero length and both profiles lose their time.
 *
 * Call this before sending the regular heartbeat: if the latest event started
 * after our own last successful send, somebody else wrote it.
 */
export async function detectSharedBucket(
  client: AWClient,
  bucketId: string,
  now: Date,
) {
  const { success, date } = await getSyncStatus()
  if (!success || !date) return
  const lastSent = new Date(date).getTime()
  // After a pause or a restart, another profile may have written while this
  // one was silent. That costs nobody any time.
  const mergeWindow = (config.heartbeat.intervalInSeconds + 20) * 1000
  if (now.getTime() - lastSent > mergeWindow) return

  const [latest] = await client.getEvents(bucketId, { limit: 1 })
  if (!latest || latest.timestamp.getTime() <= lastSent) return

  const { firstWarning } = await addSharedBucketSighting(now)
  if (firstWarning) {
    emitNotification(
      'Browser time is not being recorded',
      'Two browsers or profiles are recording to the same place, so ActivityWatch counts neither. Click the ActivityWatch icon to see what to do.',
    )
  }
}
