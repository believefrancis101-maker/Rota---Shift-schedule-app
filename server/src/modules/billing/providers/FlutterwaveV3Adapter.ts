import crypto from 'crypto';
import {
  assertTransactionMatchesExpectations,
  type CreateCheckoutInput,
  type CreateCheckoutResult,
  type PaymentProvider,
  type ProviderEvent,
  type VerifyTransactionInput,
  type VerifiedTransaction,
  type VerifyWebhookInput,
} from './PaymentProvider.js';

export interface FlutterwaveV3AdapterOptions {
  secretKey?: string;
  webhookSecret?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://api.flutterwave.com';
const PROVIDER = 'flutterwave' as const;

function requireSecret(value: string | undefined, name: string): string {
  if (!value || !value.trim()) throw new Error(`${name} is required; no insecure default secret is allowed`);
  return value;
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function asOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s ? s : undefined;
}

function parseMeta(value: unknown): Record<string, any> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return asRecord(value);
}

/** Exact integer-minor-unit -> major-unit decimal string. No floating-point arithmetic. */
export function minorUnitsToMajorUnitString(amountMinorUnits: number, minorUnitDigits = 2): string {
  if (!Number.isSafeInteger(amountMinorUnits)) throw new Error('amountMinorUnits must be a safe integer');
  if (amountMinorUnits < 0) throw new Error('amountMinorUnits must be non-negative');
  if (!Number.isInteger(minorUnitDigits) || minorUnitDigits < 0 || minorUnitDigits > 12) {
    throw new Error('minorUnitDigits must be an integer between 0 and 12');
  }

  const value = BigInt(amountMinorUnits);
  if (minorUnitDigits === 0) return value.toString();

  const factor = 10n ** BigInt(minorUnitDigits);
  const whole = value / factor;
  const fraction = value % factor;
  return `${whole.toString()}.${fraction.toString().padStart(minorUnitDigits, '0')}`;
}

/** Exact major-unit decimal string/number -> integer minor units. Rejects sub-minor-unit precision. */
export function majorUnitStringToMinorUnits(amount: string | number, minorUnitDigits = 2): number {
  if (!Number.isInteger(minorUnitDigits) || minorUnitDigits < 0 || minorUnitDigits > 12) {
    throw new Error('minorUnitDigits must be an integer between 0 and 12');
  }
  const raw = typeof amount === 'number' ? String(amount) : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`Invalid non-negative decimal amount: ${raw}`);

  const [wholeRaw, fracRaw = ''] = raw.split('.');
  const factor = 10n ** BigInt(minorUnitDigits);
  const whole = BigInt(wholeRaw || '0');

  let fraction = 0n;
  if (minorUnitDigits > 0) {
    const used = fracRaw.slice(0, minorUnitDigits).padEnd(minorUnitDigits, '0');
    fraction = BigInt(used || '0');
  }

  if (fracRaw.length > minorUnitDigits) {
    const extra = fracRaw.slice(minorUnitDigits);
    if (extra.replace(/0/g, '').length > 0) throw new Error('Amount has precision smaller than one minor unit');
  }

  const minor = whole * factor + fraction;
  const asNumber = Number(minor);
  if (!Number.isSafeInteger(asNumber)) throw new Error('Amount exceeds safe integer minor units');
  return asNumber;
}

const SENSITIVE_KEYS = new Set([
  'card',
  'card_number',
  'cardnumber',
  'cvv',
  'cvv2',
  'cvc',
  'pin',
  'password',
  'secret',
  'token',
  'authorization',
  'maskedpan',
  'masked_pan',
  'expiry',
  'exp_month',
  'exp_year',
  'pan',
  'customer',
  'customer_id',
  'customerId',
  'customer_code',
  'customerCode',
  'customer_name',
  'customer_email',
  'email',
  'billing_email',
  'billingEmail',
  'name',
  'phone',
  'phonenumber',
  'phone_number',
  'full_name',
  'firstname',
  'lastname',
  'address',
]);

function sanitizePaymentData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizePaymentData);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    out[key] = sanitizePaymentData(val);
  }
  return out;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

async function parseJsonResponse(res: Response, context: string): Promise<any> {
  const json: any = await res.json().catch(() => null);
  if (!res.ok || (json && json.status === false)) {
    const message = json?.message || `${context} failed with HTTP ${res.status}`;
    throw new Error(message);
  }
  return json;
}

export class FlutterwaveV3Adapter implements PaymentProvider {
  readonly name = PROVIDER;

  private readonly secretKey?: string;
  private readonly webhookSecret?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: FlutterwaveV3AdapterOptions = {}) {
    this.secretKey = options.secretKey;
    this.webhookSecret = options.webhookSecret;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    const secretKey = requireSecret(this.secretKey, 'FLUTTERWAVE_SECRET_KEY');
    if (!input.txRef || !input.txRef.trim()) throw new Error('txRef is required and must be server-generated');
    if (!input.redirectUrl) throw new Error('redirectUrl is required');
    if (!input.customer?.email) throw new Error('customer.email is required');
    const minorUnitDigits = input.minorUnitDigits ?? 2;
    const amount = minorUnitsToMajorUnitString(input.amountMinorUnits, minorUnitDigits);

    const res = await this.fetchImpl(`${this.baseUrl}/v3/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tx_ref: input.txRef,
        amount,
        currency: input.currency,
        redirect_url: input.redirectUrl,
        customer: input.customer,
        meta: input.metadata || {},
        ...(input.paymentPlan ? { payment_plan: input.paymentPlan } : {}),
      }),
    });

    const json = await parseJsonResponse(res, 'Flutterwave createCheckout');
    const link = json?.data?.link;
    if (!link) throw new Error('Flutterwave createCheckout response missing data.link');

    return {
      provider: PROVIDER,
      authorizationUrl: String(link),
      txRef: input.txRef,
      raw: sanitizePaymentData(json),
    };
  }

  async verifyTransaction(input: VerifyTransactionInput): Promise<VerifiedTransaction> {
    const secretKey = requireSecret(this.secretKey, 'FLUTTERWAVE_SECRET_KEY');
    if (!input.transactionId || !String(input.transactionId).trim()) throw new Error('transactionId is required');

    // Verification without server-owned expectations is meaningless: fail closed.
    // These values come only from our payment_intent, never from webhook metadata.
    if (!input.txRef || !input.txRef.trim()) throw new Error('txRef is required for verification');
    if (!Number.isSafeInteger(input.expectedAmountMinorUnits) || input.expectedAmountMinorUnits < 0) {
      throw new Error('expectedAmountMinorUnits must be a non-negative safe integer');
    }
    if (!input.expectedCurrency || !input.expectedCurrency.trim()) throw new Error('expectedCurrency is required');
    if (!input.expectedPaymentId || !input.expectedPaymentId.trim()) {
      throw new Error('expectedPaymentId is required');
    }

    const minorUnitDigits = input.minorUnitDigits ?? 2;
    const id = encodeURIComponent(String(input.transactionId).trim());

    const res = await this.fetchImpl(`${this.baseUrl}/v3/transactions/${id}/verify`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    const json = await parseJsonResponse(res, 'Flutterwave verifyTransaction');
    const data = json?.data || {};
    const meta = parseMeta(data.meta ?? data.metadata);
    const teamId =
      asOptionalString(meta.team_id) ||
      asOptionalString(meta.teamId) ||
      asOptionalString(meta.organisation_id) ||
      asOptionalString(meta.organisationId) ||
      asOptionalString(data.team_id);
    const organisationId = asOptionalString(meta.organisation_id) || asOptionalString(meta.organisationId) || teamId;
    const paymentId = asOptionalString(meta.payment_id) || asOptionalString(meta.paymentId) || asOptionalString(meta.internal_payment_id);
    const currency = String(data.currency || '').toUpperCase();
    const amountRaw = data.amount ?? data.charged_amount;
    const amountMinorUnits = majorUnitStringToMinorUnits(amountRaw ?? '0', minorUnitDigits);

    const verified: VerifiedTransaction = {
      provider: PROVIDER,
      providerTransactionId: String(data.id ?? input.transactionId),
      txRef: String(data.tx_ref ?? input.txRef ?? ''),
      status: String(data.status || ''),
      amountMinorUnits,
      currency,
      minorUnitDigits,
      teamId,
      organisationId,
      paymentId,
      raw: sanitizePaymentData(json),
    };

    // Enforces status, exact amount, currency, tx_ref, provider transaction id,
    // internal payment id and (when supplied) team id before any fulfilment.
    assertTransactionMatchesExpectations(verified, input);
    return verified;
  }

  verifyWebhook(input: VerifyWebhookInput): boolean {
    const webhookSecret = input.webhookSecret !== undefined ? input.webhookSecret : this.webhookSecret;
    if (!webhookSecret || !webhookSecret.trim()) return false;
    if (input.rawBody === undefined || input.rawBody === null) return false;

    const headerSignature =
      input.signature ||
      (typeof input.headers?.['verif-hash'] === 'string' ? input.headers['verif-hash'] : undefined) ||
      (Array.isArray(input.headers?.['verif-hash']) ? input.headers['verif-hash'][0] : undefined);
    if (!headerSignature) return false;

    // Flutterwave v3 verif-hash is an exact secret match; it is not an HMAC and does not sign raw body bytes.
    return timingSafeEqualString(headerSignature, webhookSecret);
  }

  parseEvent(raw: string | Buffer | unknown, minorUnitDigits = 2): ProviderEvent {
    let parsed: unknown = raw;
    if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new Error('Invalid Flutterwave webhook JSON');
      }
    }
    const event = asRecord(parsed);
    const data = asRecord(event.data);
    const meta = parseMeta(data.meta ?? data.metadata);
    const type = String(event.event || event.type || 'unknown');
    const providerTransactionId = asOptionalString(data.id ?? data.transaction_id ?? data.transactionId ?? event.id);
    const txRef = asOptionalString(data.tx_ref ?? data.txRef ?? data.reference);
    const status = asOptionalString(data.status);
    const currency = asOptionalString(data.currency)?.toUpperCase();
    const teamId =
      asOptionalString(meta.team_id) ||
      asOptionalString(meta.teamId) ||
      asOptionalString(meta.organisation_id) ||
      asOptionalString(meta.organisationId) ||
      asOptionalString(data.team_id);
    const organisationId = asOptionalString(meta.organisation_id) || asOptionalString(meta.organisationId) || teamId;
    const paymentId = asOptionalString(meta.payment_id) || asOptionalString(meta.paymentId) || asOptionalString(meta.internal_payment_id);
    const providerEventId = asOptionalString(
      event.id ?? event.event_id ?? event.eventId ?? event.webhook_id ?? event.webhookId ?? data.event_id
    );

    let amountMinorUnits: number | undefined;
    if (data.amount !== undefined && data.amount !== null) {
      amountMinorUnits = majorUnitStringToMinorUnits(data.amount, minorUnitDigits);
    }

    const statusPart = status ?? '';
    const compositeKey = [
      PROVIDER,
      type,
      providerTransactionId ?? '',
      txRef ?? '',
      statusPart,
    ].join(':');
    const dedupeKey = providerEventId ? `${PROVIDER}:event:${providerEventId}` : compositeKey;
    const eventId = providerEventId ? `${PROVIDER}:event:${providerEventId}` : dedupeKey;

    return {
      provider: PROVIDER,
      type,
      eventId,
      dedupeKey,
      providerTransactionId,
      txRef,
      status,
      amountMinorUnits,
      currency,
      teamId,
      organisationId,
      paymentId,
      raw: sanitizePaymentData(parsed),
    };
  }
}
