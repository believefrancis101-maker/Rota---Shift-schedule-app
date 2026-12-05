/**
 * @deprecated Legacy Paystack webhook processing. No active route is mounted.
 * Retained only for historical reconciliation and the signature unit test.
 * Do not use to grant or change entitlements. Flutterwave is the sole active provider.
 */
import crypto from 'crypto';
import pg from 'pg';

export interface PaystackEvent {
  event: 'charge.success' | 'invoice.payment_failed' | 'subscription.disable';
  data: {
    id: number;
    reference: string;
    amount: number; // Paystack amounts are in kobo/cents (minor units)
    currency: string;
    customer: {
      email: string;
      customer_code: string;
    };
    metadata?: {
      team_id?: string;
      idempotency_key?: string;
    };
    plan?: {
      plan_code: string;
      name: string;
    };
  };
}

/**
 * Verifies the Paystack webhook signature using HMAC SHA512.
 * Crucial security requirement: mobile apps/attackers cannot forge payment successes.
 */
export function verifyPaystackSignature(rawBody: string | Buffer, signature: string, secretKey: string): boolean {
  if (!signature || !secretKey) return false;

  const expectedSignature = crypto
    .createHmac('sha512', secretKey)
    .update(rawBody)
    .digest('hex');

  // Use timing-safe equal to prevent timing attacks
  const sigBuffer = Buffer.from(signature, 'hex');
  const expectedBuffer = Buffer.from(expectedSignature, 'hex');

  if (sigBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuffer, expectedBuffer);
}

/**
 * Processes incoming Paystack webhook idempotently with background ledger recording.
 */
export async function processPaystackWebhook(
  dbPool: pg.Pool,
  event: PaystackEvent
): Promise<{ status: 'PROCESSED' | 'DUPLICATE' | 'IGNORED'; message: string }> {
  const eventId = `paystack_${event.data.id || event.data.reference}`;

  // Step 1: Idempotency Check in processed_webhooks
  const checkRes = await dbPool.query(
    'SELECT event_id FROM processed_webhooks WHERE event_id = $1',
    [eventId]
  );

  if (checkRes.rowCount && checkRes.rowCount > 0) {
    return {
      status: 'DUPLICATE',
      message: `Event ${eventId} has already been processed. Ignoring duplicate.`,
    };
  }

  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    // Record event as processed immediately inside transaction
    await client.query(
      'INSERT INTO processed_webhooks (event_id, provider, event_type) VALUES ($1, $2, $3)',
      [eventId, 'paystack', event.event]
    );

    const teamId = event.data.metadata?.team_id;

    if (teamId) {
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
    }

    if (event.event === 'charge.success') {
      if (teamId) {
        // Activate subscription
        await client.query(
          `UPDATE teams 
           SET subscription_status = 'ACTIVE', 
               grace_period_end = NULL, 
               paystack_customer_code = $1, 
               updated_at = NOW() 
           WHERE id = $2`,
          [event.data.customer.customer_code, teamId]
        );

        // Immutable Ledger Entry: Every charge is permanently recorded
        await client.query(
          `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            crypto.randomUUID(),
            teamId,
            event.data.amount,
            event.data.currency || 'USD',
            'SUBSCRIPTION_CHARGE',
            `Paystack charge success for reference ${event.data.reference}`,
            event.data.reference,
          ]
        );
      }
    } else if (event.event === 'invoice.payment_failed') {
      if (teamId) {
        // Initiate 7-day grace period
        await client.query(
          `UPDATE teams 
           SET subscription_status = 'GRACE_PERIOD', 
               grace_period_end = NOW() + INTERVAL '7 days', 
               updated_at = NOW() 
           WHERE id = $1`,
          [teamId]
        );
      }
    }

    await client.query('COMMIT');

    return {
      status: 'PROCESSED',
      message: `Successfully processed event ${event.event} for team ${teamId || 'unknown'}`,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
