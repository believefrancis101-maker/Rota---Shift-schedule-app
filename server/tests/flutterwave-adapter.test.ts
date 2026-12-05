import { describe, it, expect, vi } from 'vitest';
import {
  FlutterwaveV3Adapter,
  minorUnitsToMajorUnitString,
  majorUnitStringToMinorUnits,
} from '../src/modules/billing/providers/FlutterwaveV3Adapter.js';
import { dedupeProviderEvents } from '../src/modules/billing/providers/PaymentProvider.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('FlutterwaveV3Adapter (mocked HTTP; no real provider calls)', () => {
  it('converts integer minor units to exact major-unit decimal strings', () => {
    expect(minorUnitsToMajorUnitString(2000)).toBe('20.00');
    expect(minorUnitsToMajorUnitString(5000)).toBe('50.00');
    expect(minorUnitsToMajorUnitString(201)).toBe('2.01');
    expect(minorUnitsToMajorUnitString(200000)).toBe('2000.00');
    expect(minorUnitsToMajorUnitString(5)).toBe('0.05');
    expect(minorUnitsToMajorUnitString(0)).toBe('0.00');
    expect(() => minorUnitsToMajorUnitString(2.5)).toThrow();
    expect(() => minorUnitsToMajorUnitString(-1)).toThrow();
  });

  it('converts exact major-unit strings back to integer minor units without floating point', () => {
    expect(majorUnitStringToMinorUnits('20.00')).toBe(2000);
    expect(majorUnitStringToMinorUnits('50.00')).toBe(5000);
    expect(majorUnitStringToMinorUnits('2.01')).toBe(201);
    expect(majorUnitStringToMinorUnits('20')).toBe(2000);
    expect(majorUnitStringToMinorUnits('20.000')).toBe(2000);
    expect(() => majorUnitStringToMinorUnits('2.011')).toThrow();
    expect(() => majorUnitStringToMinorUnits('-2.01')).toThrow();
  });

  it('createCheckout posts server-owned tx_ref and exact amount string to Flutterwave v3', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'success', message: 'Hosted Link', data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/x' } })) as any;
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl });

    const result = await adapter.createCheckout({
      txRef: 'rota_internal_123',
      amountMinorUnits: 2000,
      currency: 'USD',
      redirectUrl: 'https://app.example.com/billing/callback',
      customer: { email: 'owner@example.com', name: 'Owner' },
      metadata: { team_id: 'team_1', payment_id: 'pay_1' },
    });

    expect(result.authorizationUrl).toBe('https://checkout.flutterwave.com/v3/hosted/pay/x');
    expect(result.txRef).toBe('rota_internal_123');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as any).mock.calls[0];
    expect(url).toBe('https://api.flutterwave.com/v3/payments');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer test-secret');
    const body = JSON.parse(init.body);
    expect(body.tx_ref).toBe('rota_internal_123');
    expect(body.amount).toBe('20.00');
    expect(body.currency).toBe('USD');
    expect(body.meta.team_id).toBe('team_1');
    expect(init.body).not.toContain('test-secret');
  });

  it('createCheckout fails closed without secret and on provider errors', async () => {
    const noSecret = new FlutterwaveV3Adapter({ fetchImpl: vi.fn() as any });
    await expect(noSecret.createCheckout({
      txRef: 'x', amountMinorUnits: 2000, currency: 'USD', redirectUrl: 'https://x', customer: { email: 'a@b.c' },
    })).rejects.toThrow(/secret/i);

    const fetchImpl = vi.fn(async () => jsonResponse({ status: false, message: 'provider rejected' }, 400)) as any;
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl });
    await expect(adapter.createCheckout({
      txRef: 'x', amountMinorUnits: 2000, currency: 'USD', redirectUrl: 'https://x', customer: { email: 'a@b.c' },
    })).rejects.toThrow(/provider rejected/i);
  });

  function verifyResponse(overrides: Record<string, any> = {}): Response {
    return jsonResponse({
      status: 'success',
      message: 'Transaction fetched successfully',
      data: {
        id: 123456,
        tx_ref: 'rota_internal_123',
        status: 'successful',
        amount: 120,
        currency: 'USD',
        meta: { team_id: 'team_1', payment_id: 'pay_1' },
        ...overrides,
      },
    });
  }

  const expectations = {
    transactionId: '123456',
    txRef: 'rota_internal_123',
    expectedAmountMinorUnits: 12000,
    expectedCurrency: 'USD',
    expectedPaymentId: 'pay_1',
    expectedTeamId: 'team_1',
  };

  it('verifyTransaction enforces every server-owned expectation on success', async () => {
    const fetchImpl = vi.fn(async () => verifyResponse()) as any;
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl });

    const tx = await adapter.verifyTransaction(expectations);
    expect(tx.status).toBe('successful');
    expect(tx.amountMinorUnits).toBe(12000);
    expect(tx.currency).toBe('USD');
    expect(tx.minorUnitDigits).toBe(2);
    expect(tx.txRef).toBe('rota_internal_123');
    expect(tx.teamId).toBe('team_1');
    expect(tx.paymentId).toBe('pay_1');
    expect((fetchImpl as any).mock.calls[0][0]).toBe('https://api.flutterwave.com/v3/transactions/123456/verify');
    expect((fetchImpl as any).mock.calls[0][1].headers.Authorization).toBe('Bearer test-secret');
  });

  it('verifyTransaction fails closed when expectations are missing', async () => {
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl: vi.fn(async () => verifyResponse()) as any });
    await expect(adapter.verifyTransaction({ transactionId: '123456' } as any)).rejects.toThrow(/txRef/i);
    await expect(adapter.verifyTransaction({ ...expectations, txRef: '' })).rejects.toThrow(/txRef/i);
    await expect(adapter.verifyTransaction({ ...expectations, expectedCurrency: '' })).rejects.toThrow(/currency/i);
    await expect(adapter.verifyTransaction({ ...expectations, expectedPaymentId: '' })).rejects.toThrow(/expectedPaymentId/i);
    await expect(adapter.verifyTransaction({ ...expectations, expectedAmountMinorUnits: 1.5 })).rejects.toThrow(/integer/i);
  });

  it('verifyTransaction rejects every possible value mismatch (mocked HTTP only)', async () => {
    const cases: Array<{ name: string; overrides: Record<string, any>; input?: Record<string, any>; message: RegExp }> = [
      { name: 'status', overrides: { status: 'failed' }, message: /status mismatch/i },
      { name: 'amount', overrides: { amount: 130 }, message: /amount mismatch/i },
      { name: 'currency', overrides: { currency: 'NGN' }, message: /currency mismatch/i },
      { name: 'tx_ref', overrides: { tx_ref: 'attacker_ref' }, message: /tx_ref mismatch/i },
      { name: 'provider transaction id', overrides: { id: 999 }, message: /transaction id mismatch/i },
      { name: 'internal payment id', overrides: { meta: { team_id: 'team_1', payment_id: 'attacker' } }, message: /payment id mismatch/i },
      { name: 'team id', overrides: { meta: { team_id: 'team_2', payment_id: 'pay_1' } }, message: /team id mismatch/i },
      { name: 'missing payment id', overrides: { meta: { team_id: 'team_1' } }, message: /payment id mismatch/i },
    ];
    for (const c of cases) {
      const adapter = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl: vi.fn(async () => verifyResponse(c.overrides)) as any });
      await expect(adapter.verifyTransaction({ ...expectations, ...(c.input || {}) })).rejects.toThrow(c.message);
    }
  });

  it('verifyTransaction accepts equivalent lower-case currency and exact 3-decimal minor units', async () => {
    const lower = new FlutterwaveV3Adapter({ secretKey: 'test-secret', fetchImpl: vi.fn(async () => verifyResponse({ currency: 'usd' })) as any });
    await expect(lower.verifyTransaction(expectations)).resolves.toMatchObject({ currency: 'USD' });

    const threeDecimals = new FlutterwaveV3Adapter({
      secretKey: 'test-secret',
      fetchImpl: vi.fn(async () => verifyResponse({ amount: 20.005, currency: 'KES' })) as any,
    });
    await expect(threeDecimals.verifyTransaction({
      ...expectations, expectedCurrency: 'kes', expectedAmountMinorUnits: 20005, minorUnitDigits: 3,
    })).resolves.toMatchObject({ amountMinorUnits: 20005, minorUnitDigits: 3, currency: 'KES' });
  });

  it('verifyWebhook verifies v3 verif-hash timing-safely and fails closed', () => {
    const adapter = new FlutterwaveV3Adapter({ webhookSecret: 'whsec' });
    const raw = JSON.stringify({ event: 'charge.completed', data: { id: 1 } });
    expect(adapter.verifyWebhook({ rawBody: raw, signature: 'whsec' })).toBe(true);
    expect(adapter.verifyWebhook({ rawBody: raw, headers: { 'verif-hash': 'whsec' } })).toBe(true);
    expect(adapter.verifyWebhook({ rawBody: raw, signature: 'wrong' })).toBe(false);
    expect(adapter.verifyWebhook({ rawBody: raw, signature: '' })).toBe(false);
    expect(adapter.verifyWebhook({ rawBody: raw })).toBe(false);
    expect(new FlutterwaveV3Adapter({ webhookSecret: '' }).verifyWebhook({ rawBody: raw, signature: 'whsec' })).toBe(false);
    expect(adapter.verifyWebhook({ rawBody: raw, signature: 'whsec', webhookSecret: '' })).toBe(false);
  });

  it('parseEvent normalizes Flutterwave v3 event without storing card credentials', () => {
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'x' });
    const event = adapter.parseEvent(JSON.stringify({
      event: 'charge.completed',
      data: {
        id: 999,
        tx_ref: 'rota_internal_123',
        status: 'successful',
        amount: 20,
        currency: 'USD',
        meta: { team_id: 'team_1' },
        card: { card_number: '4242424242424242', cvv: '123' },
      },
    }));

    expect(event.provider).toBe('flutterwave');
    expect(event.type).toBe('charge.completed');
    expect(event.providerTransactionId).toBe('999');
    expect(event.txRef).toBe('rota_internal_123');
    expect(event.status).toBe('successful');
    expect(event.amountMinorUnits).toBe(2000);
    expect(event.currency).toBe('USD');
    expect(event.teamId).toBe('team_1');
    expect((event.raw as any).data.card).toBeUndefined();
  });

  it('event identity ignores exact redelivery but not a legitimate later status change', () => {
    const adapter = new FlutterwaveV3Adapter({ secretKey: 'x' });
    const raw = {
      event: 'charge.completed',
      data: {
        id: 123,
        tx_ref: 'rota_internal_123',
        status: 'successful',
        amount: 20,
        currency: 'USD',
        meta: { team_id: 'team_1' },
      },
    };

    const first = adapter.parseEvent(raw);
    const exactRedelivery = adapter.parseEvent(structuredClone(raw));
    const laterStatusChange = adapter.parseEvent({ ...structuredClone(raw), data: { ...structuredClone(raw.data), status: 'failed' } });

    expect(first.eventId).toBe(exactRedelivery.eventId);
    expect(first.dedupeKey).toBe(exactRedelivery.dedupeKey);
    expect(dedupeProviderEvents([first, exactRedelivery])).toHaveLength(1); // exact redelivery ignored

    expect(laterStatusChange.providerTransactionId).toBe(first.providerTransactionId); // same transaction...
    expect(laterStatusChange.status).not.toBe(first.status); // ...but legitimate later status
    expect(laterStatusChange.eventId).not.toBe(first.eventId);
    expect(dedupeProviderEvents([first, exactRedelivery, laterStatusChange])).toHaveLength(2); // later status not discarded
  });
});