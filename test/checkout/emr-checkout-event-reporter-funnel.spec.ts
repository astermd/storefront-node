import { CheckoutEvent } from '@astermd-hq/sdk';
import { EmrCheckoutEventReporter } from '../../src/checkout/emr-checkout-event-reporter';
import { Totals } from '../../src/checkout/totals';
import { capturedLog, fakeClients, response } from '../support/fake-emr-client';

const SESSION = 'sess-1';
const PRODUCT_ID = '6a1c28245f315cee0e41c346';

/** The funnel's detail events and the `payment_method` the EMR is sent. */
describe('EmrCheckoutEventReporter funnel events', () => {
  function build() {
    const create = jest.fn().mockResolvedValue(response({}));
    const update = jest.fn().mockResolvedValue(response({}));
    const { log } = capturedLog();
    const events = { append: jest.fn().mockResolvedValue(undefined) };
    const config = { app: { session: { analytics: true } }, verification: { enabled: false }, get: (_k: string, d: unknown) => d };

    const reporter = new EmrCheckoutEventReporter(
      fakeClients({ checkoutEvents: { create, update } }),
      events as never,
      { findByReference: jest.fn().mockResolvedValue(null) } as never,
      log,
      null,
      config as never,
      null,
    );

    return { reporter, create, update, events };
  }

  const totals = Totals.of(12000, null);

  it('sends added_shipping_info through the create endpoint with the total, currency and product', async () => {
    const t = build();
    await t.reporter.addedShippingInfo(SESSION, totals, PRODUCT_ID);

    expect(t.update).not.toHaveBeenCalled();
    expect(t.create).toHaveBeenCalledWith(SESSION, { order_total: 120, currency: 'USD', product_id: PRODUCT_ID }, CheckoutEvent.AddedShippingInfo);
    expect(t.events.append).toHaveBeenCalledWith(SESSION, 'checkout.shipping_added', { total_cents: 12000 });
  });

  it('sends added_payment_info with the EMR payment method for the credential kind', async () => {
    const t = build();
    await t.reporter.addedPaymentInfo(SESSION, totals, PRODUCT_ID, 'token');

    expect(t.create).toHaveBeenCalledWith(SESSION, { order_total: 120, currency: 'USD', product_id: PRODUCT_ID, payment_method: 'card' }, CheckoutEvent.AddedPaymentInfo);
  });

  it.each([
    ['a placeholder id', 'not-an-object-id'],
    ['no product', null],
  ])('leaves product_id out for %s', async (_label, productId) => {
    const t = build();
    await t.reporter.addedShippingInfo(SESSION, totals, productId);

    expect(t.create.mock.calls[0][1]).not.toHaveProperty('product_id');
  });

  it('keeps the local trail but sends nothing without a session', async () => {
    const t = build();
    await t.reporter.addedPaymentInfo(null, totals, PRODUCT_ID, 'card');

    expect(t.create).not.toHaveBeenCalled();
    expect(t.events.append).toHaveBeenCalledWith('', 'checkout.payment_added', { total_cents: 12000, payment_method: 'card' });
  });

  it.each([
    ['stripe token', 'token', 'card'],
    ['stored instrument', 'stored_instrument', 'card'],
    ['order reference', 'order_reference', 'card'],
    ['raw card', 'card', 'card'],
    ['already EMR vocabulary', 'paypal', 'paypal'],
    ['unknown kind', 'bitcoin', null],
  ])('sends the final funnel event only a payment method the EMR accepts (%s)', async (_label, recorded, expected) => {
    const t = build();
    await t.reporter.journeyCompleted(SESSION, true, 12000, 12000, recorded, ['34788'], null);

    const data = t.update.mock.calls[0][0].data as Record<string, unknown>;
    if (expected === null) {
      expect(data).not.toHaveProperty('payment_method');
    } else {
      expect(data.payment_method).toBe(expected);
    }
  });
});
