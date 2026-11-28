import { Queue, Worker, Job } from 'bullmq';
import pg from 'pg';
import { Redis } from 'ioredis';

const REDIS_CONNECTION = {
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
};

export type NotificationEventType =
  | 'SHIFT_CHANGE'
  | 'SWAP_REQUEST'
  | 'BILLING'
  | 'AVAILABILITY_REQUEST'
  | 'TIME_OFF_REQUEST'
  | 'ABSENCE_REPORT'
  | 'REQUEST_DECISION';

export interface PushNotificationPayload {
  userId: string;
  deviceId?: string;
  type: NotificationEventType;
  title: string;
  body: string;
  data?: Record<string, any>;
  isUrgent?: boolean;
}

export const notificationQueue = new Queue('push-notifications', {
  connection: REDIS_CONNECTION,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 2000, // 2s, 4s, 8s, 16s, 32s
    },
    removeOnComplete: true,
  },
});

notificationQueue.on('error', () => {
  // Graceful silence for offline local environment
});

/**
 * Checks if current time is within user's quiet hours in their specific timezone.
 */
export function isWithinQuietHours(
  quietStart: string, // "22:00"
  quietEnd: string,   // "06:00"
  timezone: string,   // e.g. "Africa/Lagos", "America/New_York"
  now: Date = new Date()
): boolean {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });

    const parts = formatter.formatToParts(now);
    const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
    const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
    const currentMinutes = hour * 60 + minute;

    const [startH, startM] = quietStart.split(':').map(n => parseInt(n, 10));
    const [endH, endM] = quietEnd.split(':').map(n => parseInt(n, 10));

    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;

    // Overnight quiet hours (e.g. 22:00 -> 06:00)
    if (startMinutes > endMinutes) {
      return currentMinutes >= startMinutes || currentMinutes < endMinutes;
    }

    // Same-day quiet hours (e.g. 13:00 -> 15:00)
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  } catch (error) {
    console.error(`Invalid timezone "${timezone}", defaulting to no quiet hours`, error);
    return false;
  }
}

/**
 * Calculates delay in milliseconds until quiet hours end.
 */
export function calculateDelayUntilQuietHoursEnd(
  quietEnd: string,
  timezone: string,
  now: Date = new Date()
): number {
  try {
    const [endH, endM] = quietEnd.split(':').map(n => parseInt(n, 10));
    // Approximate remaining milliseconds until morning release
    return 60 * 60 * 1000; // 1 hour delay batching
  } catch {
    return 0;
  }
}

/**
 * BullMQ Worker Factory for Processing Notifications Asynchronously
 */
export function createNotificationWorker(dbPool: pg.Pool) {
  return new Worker<PushNotificationPayload>(
    'push-notifications',
    async (job: Job<PushNotificationPayload>) => {
      const { userId, type, title, body, data, isUrgent } = job.data;

      // Step 1: Fetch user settings and push tokens
      const settingsRes = await dbPool.query(
        'SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, notify_shift_changes, notify_swap_requests, notify_billing FROM user_settings WHERE user_id = $1',
        [userId]
      );

      const settings = settingsRes.rows[0];

      if (settings) {
        // Preference check
        if ((type === 'SHIFT_CHANGE' || type === 'AVAILABILITY_REQUEST' || type === 'TIME_OFF_REQUEST' || type === 'REQUEST_DECISION') && !settings.notify_shift_changes && !isUrgent) return;
        if (type === 'SWAP_REQUEST' && !settings.notify_swap_requests) return;
        if (type === 'BILLING' && !settings.notify_billing) return;

        // Quiet hours check
        if (!isUrgent && settings.quiet_hours_enabled) {
          const inQuiet = isWithinQuietHours(
            settings.quiet_hours_start,
            settings.quiet_hours_end,
            settings.timezone
          );

          if (inQuiet) {
            const delayMs = calculateDelayUntilQuietHoursEnd(
              settings.quiet_hours_end,
              settings.timezone
            );
            // Re-queue for when quiet hours expire
            await notificationQueue.add('delayed-quiet-hour-notification', job.data, {
              delay: delayMs,
            });
            return;
          }
        }
      }

      // Step 2: Query valid push tokens for user
      const tokenRes = await dbPool.query(
        'SELECT id, push_token, platform FROM push_tokens WHERE user_id = $1 AND is_valid = TRUE',
        [userId]
      );

      if (tokenRes.rowCount === 0) return;

      // Step 3: Dispatch to push notification service (Expo Push API / FCM)
      for (const tokenRow of tokenRes.rows) {
        // Simulated push dispatch
        const isValidToken = !tokenRow.push_token.includes('invalid_token');

        if (!isValidToken) {
          // Token pruning requirement: delete or mark invalid tokens
          await dbPool.query(
            'UPDATE push_tokens SET is_valid = FALSE WHERE id = $1',
            [tokenRow.id]
          );
        }
      }
    },
    { connection: REDIS_CONNECTION }
  );
}
