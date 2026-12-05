/**
 * Payment provider abstraction (payment-owned, provider-independent).
 *
 * A provider may be added by implementing PaymentProvider; no entitlement,
 * subscription, ledger or fulfilment code should depend on a provider name.
 * Flutterwave v3 is currently the only implemented provider; Paystack remains
 * in the primary tree until a migration/deprecation strategy is approved.
 */

/** Open union: known providers keep editor support, new codes remain valid. */
export type PaymentProviderName = 'flutterwave' | 'paystack' | (string & {});

export type MinorUnits = number; // integer minor units; no floating-point money arithmetic

export interface CheckoutCustomer {
  email: string;
  name?: string;
  phonenumber?: string;
}

export interface CreateCheckoutInput {
  txRef: string;
  amountMinorUnits: MinorUnits;
  currency: string; // ISO 4217; USD currently, but multi-currency is supported
  countryCode?: string; // ISO 3166-1 alpha-2 market; drives market-aware pricing
  minorUnitDigits?: number; // currency-dependent (USD 2, some currencies 0/3)
  redirectUrl: string;
  customer: CheckoutCustomer;
  metadata?: Record<string, unknown>;
  paymentPlan?: string;
}

export interface CreateCheckoutResult {
  provider: PaymentProviderName;
  authorizationUrl: string;
  txRef: string;
  raw: unknown;
}

/**
 * All expectations are server-owned values from the payment_intent and must be
 * enforced by every provider implementation. No webhook or redirect payload is
 * authoritative. Missing expectations fail closed.
 */
export interface VerifyTransactionInput {
  transactionId: string;
  txRef: string;
  expectedAmountMinorUnits: MinorUnits;
  expectedCurrency: string;
  expectedPaymentId: string;
  expectedTeamId?: string;
  expectedStatus?: string; // default: 'successful'
  minorUnitDigits?: number;
}

export interface VerifiedTransaction {
  provider: PaymentProviderName;
  providerTransactionId: string;
  txRef: string;
  status: string;
  amountMinorUnits: MinorUnits;
  currency: string;
  minorUnitDigits: number;
  teamId?: string;
  organisationId?: string;
  paymentId?: string;
  raw: unknown;
}

export interface VerifyWebhookInput {
  rawBody: string | Buffer;
  signature?: string;
  webhookSecret?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export type ProviderEventType = string;

export interface ProviderEvent {
  provider: PaymentProviderName;
  type: ProviderEventType;
  /** Provider event id when supplied; otherwise stable composite dedupe key. */
  eventId: string;
  dedupeKey: string;
  providerTransactionId?: string;
  txRef?: string;
  status?: string;
  amountMinorUnits?: MinorUnits;
  currency?: string;
  teamId?: string;
  organisationId?: string;
  paymentId?: string;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: PaymentProviderName;
  createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult>;
  verifyTransaction(input: VerifyTransactionInput): Promise<VerifiedTransaction>;
  verifyWebhook(input: VerifyWebhookInput): boolean;
  parseEvent(raw: string | Buffer | unknown, minorUnitDigits?: number): ProviderEvent;
}

/** Pure dedupe helper: exact redelivery has same key; later status has a new key. */
export function dedupeProviderEvents(events: ProviderEvent[]): ProviderEvent[] {
  const seen = new Set<string>();
  const out: ProviderEvent[] = [];
  for (const event of events) {
    const key = event.dedupeKey || event.eventId;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
  }
  return out;
}

/**
 * Provider-independent verification gate. Every value that the server owns
 * must match the provider's verified transaction exactly; any mismatch throws.
 * Call this immediately after a provider verify call and before any fulfilment.
 */
export function assertTransactionMatchesExpectations(
  verified: VerifiedTransaction,
  expected: VerifyTransactionInput
): void {
  const wantedStatus = expected.expectedStatus ?? 'successful';
  if (verified.status !== wantedStatus) {
    throw new Error(`Transaction status mismatch: expected ${wantedStatus}, got ${verified.status || '<none>'}`);
  }
  if (verified.providerTransactionId !== String(expected.transactionId).trim()) {
    throw new Error('Transaction id mismatch');
  }
  if (verified.txRef !== expected.txRef.trim()) {
    throw new Error('tx_ref mismatch');
  }
  if (verified.amountMinorUnits !== expected.expectedAmountMinorUnits) {
    throw new Error(
      `Amount mismatch: expected ${expected.expectedAmountMinorUnits} minor units, got ${verified.amountMinorUnits}`
    );
  }
  if (verified.currency.toUpperCase() !== expected.expectedCurrency.trim().toUpperCase()) {
    throw new Error(`Currency mismatch: expected ${expected.expectedCurrency}, got ${verified.currency}`);
  }
  if (verified.paymentId !== expected.expectedPaymentId.trim()) {
    throw new Error('Internal payment id mismatch: provider meta must echo the payment_intent id');
  }
  if (expected.expectedTeamId && verified.teamId !== expected.expectedTeamId.trim()) {
    throw new Error('Team id mismatch: provider meta must echo the owning team');
  }
}
